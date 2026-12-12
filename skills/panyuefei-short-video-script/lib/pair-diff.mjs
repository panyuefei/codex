// 成对对比：同一条任务的 AI 稿和定稿放在一起，数出哪些句子留下了、哪些被删了、哪些是新写的。
// 这里只出材料和记数。一处差异算哪一类、要不要升格成规则，由主控读完材料后判断；
// 升格之前还要在核心样本上数一遍（references/memory-system.md“首稿和定稿成对学习”）。

import { analyzeScriptMetrics } from "./script-integrity.mjs";
import { toBlindText } from "./blind-compare.mjs";
import { MARKERS, measureFingerprint, splitSentences } from "./style-fingerprint.mjs";

export const EDITORS = ["老潘", "客户", "混合", "不明"];
export const DIRECTIONS = ["AI稿被改", "AI改动被退回"];
export const TYPES = ["文风", "事实口径", "客户要求"];
// 同一类差异要在几对样本里出现才提示可以升格。只数老潘本人改的、类型是文风的；
// 客户改的不等于老潘的写法，只当旁证。
export const PROMOTE_MIN_PAIRS = 2;
// 一句话有六成的二字组能在对面找到，算“改写后留下”；不到六成算删掉或新写。
// 2026-11-14 在核心样本上数过：19 篇两两互比 342 次、19422 句，被算成“留下”的 21 句（1 句相同、20 句改写，0.11%）。
export const NEAR_RATIO = 0.6;

// AI 稿常把口播装在一份带小标题的文档里（变更记录、评分表、素材清单、标题候选都在同一个文件）。
// 三种情况：小标题是幕标题的（“## 第一幕｜……”），从第一幕取到最后一幕结束；
// 有“口播/正文/终稿/脚本”小节的，只取那一节；都没有的整篇照用，但文末的对照表、清单之类附录切掉。
const BODY_HEADINGS = [/口播/, /正文/, /终稿|定稿/, /脚本/];
const NOT_BODY = /候选|备选|标题|文案|方案|变更|评分|对照|清单|缺口|素材/;
const APPENDIX = /对照|清单|缺口|变更|评分|可选|砍位|版本历史|待确认|改了/;
const ACT_HEADING = /^(?:第[一二三四五六七八九十\d]+(?:幕|部分|场)|开场|结尾|收尾|尾声|S\d+)\s*(?:[｜|:：]|$)/;

// docx 转文本（corpus/_work/docx2txt.py）的首行是修订统计字典，文末 "[批注]" 之后是审阅批注，两者都不是稿件。
function stripDocxWrap(raw) {
  return String(raw || "")
    .replace(/^\s*\{'ins'[^\n]*\}\s*\n/, "")
    .replace(/\n+\[批注\][\s\S]*$/, "");
}

export function extractDraftBody(raw) {
  const lines = stripDocxWrap(raw)
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const headings = [];
  lines.forEach((line, index) => {
    const match = line.match(/^(#{1,6})\s+(.*)$/);
    if (match) headings.push({ index, level: match[1].length, title: match[2].trim(), act: ACT_HEADING.test(match[2].trim()) });
  });
  // 幕标题先单独记、从正文里拿出来：留在里面的话，“失败镜头”“不替我出画面”这类字眼会让后面整段被当成画面小节。
  const scaffold = [];
  for (const item of headings) if (item.act) scaffold.push(item.title);
  const acts = headings.filter((item) => item.act);
  let start = 0;
  let end = lines.length;
  let section = "";
  if (acts.length >= 2) {
    const last = acts.at(-1);
    const next = headings.find((item) => item.index > last.index && !item.act && item.level <= last.level);
    start = acts[0].index;
    if (next) end = next.index;
    section = `${acts[0].title} 到 ${last.title}`;
  } else {
    const hit = BODY_HEADINGS.map((pattern) => headings.find((item) => !item.act && pattern.test(item.title) && !NOT_BODY.test(item.title))).find(Boolean);
    if (hit) {
      const next = headings.find((item) => item.index > hit.index && item.level <= hit.level);
      start = hit.index + 1;
      if (next) end = next.index;
      section = hit.title;
    } else {
      const appendix = headings.find((item) => item.index > lines.length * 0.4 && APPENDIX.test(item.title));
      if (appendix) end = appendix.index;
    }
  }
  // 幕标题先单独记、从正文里拿出来：留在里面的话，“失败镜头”“不替我出画面”这类字眼会让后面整段被当成画面小节。
  // 附录小节（对照表 / 清单 / 砍位…）在 AI 稿里会把相邻的口播整块带进去，所以短小节整块不进正文，只记进结构行。
  const appendixIndex = new Set();
  for (let i = 0; i < headings.length; i += 1) {
    const item = headings[i];
    if (item.act) continue;
    const next = headings[i + 1];
    const stop = next ? next.index : end;
    if (stop - item.index <= 3) appendixIndex.add(item.index);
  }
  const kept = [];
  for (let index = start; index < end; index += 1) {
    const heading = headings.find((item) => item.index === index);
    if (heading && appendixIndex.has(index)) continue;
    if (!heading) {
      const inside = [...headings].reverse().find((item) => item.index < index);
      if (!inside || !appendixIndex.has(inside.index)) kept.push(lines[index]);
    }
  }
  return { text: kept.join("\n"), section, scaffold };
}

// 结构行：AI 稿里的“第一幕：品牌背书”“① 开场（0-8s）”“（潘越飞即时解读：…）”这类段落标签和旁注。
// 它们不是口播，但留不留本身就是一处差异，所以单独数出来，不混进句子里。
// 2026-11-14 在核心样本上数过：20 篇里一行都没有（002 的“【实测回填：归档真实结果】”是画面备注；时间码只出现在备注里，不在口播行）。
// 只认独占一行的标签：一行里只有标签（允许时间码），后面不接口播。
const SCAFFOLD = [
  /^(?:\*+)?【?第[一二三四五六七八九十\d]+(?:幕|部分|场)】?(?:\s*[:：｜|][^。！？]{0,24})?(?:\*+)?$/, // “第一幕：品牌背书”“**【第三幕｜剧组第一次吵架】**”
  /^(?:\*+)?【?(?:开场|结尾|收尾|尾声)】?(?:\s*[:：｜|][^。！？]{0,24})?(?:\*+)?$/, // “## 开场｜…（V2 原文）”
  /^(?:\*+)?【?[①②③④⑤⑥⑦⑧⑨⑩][^。！？，]{0,30}(?:】?\*+)?$/, // “**① 开场（0-8s）**”
  /^(?:\*+)?【?S\d+\s*[·｜|:：][^。！？]{0,30}(?:】?\*+)?$/, // “### S1 开场｜学费（0-20s）”
  /^(?:\*+)?【?(?:潘越飞)?即时解读】?[:：]/, // “（潘越飞即时解读：…）”经 toBlindText 剥括号后成“潘越飞即时解读：…”
];

export function isScaffoldLine(line) {
  const text = String(line || "").trim();
  return SCAFFOLD.some((pattern) => pattern.test(text));
}

const normalize = (text) => String(text || "").replace(/[\s\p{P}\p{S}]/gu, "");

export function toUnits(text) {
  return splitSentences(text)
    .map((raw) => ({ raw: raw.trim(), key: normalize(raw) }))
    .filter((unit) => unit.key.length > 0);
}

// 二字组按“字”数：一个汉字算一个，一串连着的英文或数字算一个。
// 不这样的话，两句话只要都提到 Eight Sleep，光这个词的字母就能凑出六成重合。
function bigrams(key) {
  const tokens = key.toLowerCase().match(/[a-z0-9]+|[^a-z0-9]/g) || [];
  const set = new Set();
  for (let index = 0; index < tokens.length - 1; index += 1) set.add(`${tokens[index]} ${tokens[index + 1]}`);
  return set;
}

// 一边的稿子：只留口播，结构行另放，量好指纹。
export function prepareSide(raw) {
  const body = extractDraftBody(raw);
  const lines = toBlindText(body.text).split("\n");
  const scaffold = new Set(body.scaffold);
  const textLines = [];
  for (const line of lines) {
    if (isScaffoldLine(line)) scaffold.add(line.replace(/\*\*/g, ""));
    else textLines.push(line);
  }
  const text = textLines.join("\n");
  return {
    section: body.section,
    text,
    scaffold: [...scaffold],
    units: toUnits(text),
    fingerprint: measureFingerprint(text),
    visual_note_count: analyzeScriptMetrics(body.text).visual_note_count,
  };
}

// 老潘的定稿按气口断行，AI 稿常是整段长句，两边的“句”长短不一样。
// 所以拿一句去对面找的时候，对面连着的 1 到 4 句拼起来都算一个候选。
const MAX_WINDOW = 4;

function buildWindows(units) {
  const bySize = Array.from({ length: MAX_WINDOW }, () => []);
  for (let start = 0; start < units.length; start += 1) {
    let key = "";
    for (let size = 1; size <= MAX_WINDOW && start + size <= units.length; size += 1) {
      key += units[start + size - 1].key;
      bySize[size - 1].push({ start, size, grams: bigrams(key) });
    }
  }
  return bySize;
}

function matchSide(units, others) {
  const whole = others.map((unit) => unit.key).join("\n");
  const otherKeys = new Set(others.map((unit) => unit.key));
  const bySize = buildWindows(others);
  return units.map((unit) => {
    // 六个字以上的句子，原样出现在对面任何位置都算留下；更短的要整句对得上，否则“凉”这种字到处都是。
    const same = unit.key.length >= 6 ? whole.includes(unit.key) : otherKeys.has(unit.key);
    if (same) return { raw: unit.raw, status: "same", score: 1, window: null };
    const grams = bigrams(unit.key);
    if (grams.size < 3) return { raw: unit.raw, status: "gone", score: 0, window: null };
    // 从最窄的窗口找起，够六成就停：对上的那几句要尽量少，免得把旁边不相干的句子也算成“留下”。
    let top = 0;
    for (const windows of bySize) {
      let best = { score: 0, window: null };
      for (const window of windows) {
        let hit = 0;
        for (const gram of grams) if (window.grams.has(gram)) hit += 1;
        const score = hit / grams.size;
        if (score > best.score) best = { score, window };
      }
      top = Math.max(top, best.score);
      if (best.score >= NEAR_RATIO) return { raw: unit.raw, status: "near", score: Math.round(best.score * 100) / 100, window: best.window };
    }
    return { raw: unit.raw, status: "gone", score: Math.round(top * 100) / 100, window: null };
  });
}

// 老潘常把 AI 稿的一个长句拆成几个短句。短句各自对得上长句，长句却对不上任何一个短句，
// 两边各算各的，数字会对不拢。所以反过来再看一遍：一句只对上了对面的一句，对面那句直接算留下；
// 对上的是连着的几句，就看对上它的那些句子拼起来能不能盖住它六成的二字组。
function markCounterparts(matches, units, counterparts, counterpartUnits) {
  const covering = counterparts.map(() => new Set());
  matches.forEach((match, index) => {
    if (match.status !== "near" || !match.window) return;
    if (match.window.size === 1) {
      if (counterparts[match.window.start].status === "gone") counterparts[match.window.start].status = "near";
      return;
    }
    const grams = bigrams(units[index].key);
    for (let at = match.window.start; at < match.window.start + match.window.size; at += 1) {
      for (const gram of grams) covering[at].add(gram);
    }
  });
  counterparts.forEach((item, index) => {
    if (item.status !== "gone" || !covering[index].size) return;
    const grams = bigrams(counterpartUnits[index].key);
    if (grams.size < 3) return;
    let hit = 0;
    for (const gram of grams) if (covering[index].has(gram)) hit += 1;
    if (hit / grams.size >= NEAR_RATIO) item.status = "near";
  });
}

const FINGERPRINT_LABELS = {
  spoken_chars: "口播字数",
  clause_median: "气口中位字数",
  clause_within_15_pct: "15 字内气口占比(%)",
  sentence_median: "整句中位字数",
  wo_per_1000: "每千字“我”",
  ni_per_1000: "每千字“你”",
  questions: "问号",
  exclaims: "感叹号",
  quoted: "引号原声",
  last_sentence_chars: "末句字数",
};

export function comparePair(draftRaw, finalRaw) {
  const draft = prepareSide(draftRaw);
  const final = prepareSide(finalRaw);
  const draftUnits = matchSide(draft.units, final.units);
  const finalUnits = matchSide(final.units, draft.units);
  markCounterparts(draftUnits, draft.units, finalUnits, final.units);
  markCounterparts(finalUnits, final.units, draftUnits, draft.units);
  const nearestDraft = (item) =>
    item.window
      ? draft.units
          .slice(item.window.start, item.window.start + item.window.size)
          .map((unit) => unit.raw)
          .join(" / ")
      : "";
  const count = (list, status) => list.filter((item) => item.status === status).length;
  const chars = (list) => list.reduce((sum, item) => sum + normalize(item.raw).length, 0);
  const finalChars = chars(finalUnits) || 1;

  const numbers = Object.entries(FINGERPRINT_LABELS)
    .map(([key, label]) => ({ key, label, draft: draft.fingerprint[key], final: final.fingerprint[key] }))
    .filter((item) => item.draft !== item.final);
  const gained = MARKERS.filter((marker) => !draft.fingerprint.markers[marker.id] && final.fingerprint.markers[marker.id]).map(
    (marker) => marker.label,
  );
  const lost = MARKERS.filter((marker) => draft.fingerprint.markers[marker.id] && !final.fingerprint.markers[marker.id]).map(
    (marker) => marker.label,
  );

  return {
    identical: draft.text.trim() === final.text.trim(),
    draft: {
      section: draft.section,
      units: draftUnits.length,
      same: count(draftUnits, "same"),
      near: count(draftUnits, "near"),
      gone: count(draftUnits, "gone"),
      scaffold: draft.scaffold,
      visual_note_count: draft.visual_note_count,
    },
    final: {
      section: final.section,
      units: finalUnits.length,
      same: count(finalUnits, "same"),
      near: count(finalUnits, "near"),
      fresh: count(finalUnits, "gone"),
      fresh_char_pct: Math.round((chars(finalUnits.filter((item) => item.status === "gone")) / finalChars) * 100),
      scaffold: final.scaffold,
      visual_note_count: final.visual_note_count,
    },
    fingerprint: { numbers, gained, lost },
    removed: draftUnits.filter((item) => item.status === "gone").map((item) => item.raw),
    added: finalUnits.filter((item) => item.status === "gone").map((item) => item.raw),
    reworked: finalUnits
      .filter((item) => item.status === "near" && item.window)
      .map((item) => ({ final: item.raw, draft: nearestDraft(item), score: item.score })),
  };
}

// 文档里「」只留给核心样本原文，这里引 AI 稿和定稿一律换成直引号。
const plainQuote = (text) => String(text || "").replace(/[「『“]/g, '"').replace(/[」』”]/g, '"');

export function formatPairDiff(meta, diff) {
  const reject = meta.direction === "AI改动被退回";
  const lines = [
    `# 成对对比：${meta.id}`,
    ``,
    `- AI 稿：${meta.draft_label}${diff.draft.section ? `（取“${diff.draft.section}”一节）` : ""}`,
    `- 定稿：${meta.final_label}`,
    `- 谁改的：${meta.editor}`,
    `- 方向：${meta.direction}${reject ? "（老潘的原稿交给 AI 润色，定稿没有采纳；下面“定稿里没有的句子”多数是 AI 加的）" : ""}`,
    ...(meta.note ? [`- 备注：${plainQuote(meta.note)}`] : []),
    ``,
    `## 数字`,
    ``,
    `- AI 稿 ${diff.draft.units} 句：原样留下 ${diff.draft.same}，改写后留下 ${diff.draft.near}，定稿里没有 ${diff.draft.gone}`,
    `- 定稿 ${diff.final.units} 句：和 AI 稿一样 ${diff.final.same}，改写 ${diff.final.near}，AI 稿里没有 ${diff.final.fresh}（占定稿口播 ${diff.final.fresh_char_pct}%）`,
    `- 结构行（幕标题、段落标签）：AI 稿 ${diff.draft.scaffold.length} 行，定稿 ${diff.final.scaffold.length} 行`,
    `- 画面备注：AI 稿 ${diff.draft.visual_note_count} 条，定稿 ${diff.final.visual_note_count} 条`,
    ``,
    `## 指纹变化（AI 稿 → 定稿）`,
    ``,
    ...(diff.fingerprint.numbers.length
      ? diff.fingerprint.numbers.map((item) => `- ${item.label}：${item.draft} → ${item.final}`)
      : [`- 数字没有变化`]),
    ...(diff.fingerprint.gained.length ? [`- 定稿有、AI 稿没有的写法：${diff.fingerprint.gained.join("、")}`] : []),
    ...(diff.fingerprint.lost.length ? [`- AI 稿有、定稿没有的写法：${diff.fingerprint.lost.join("、")}`] : []),
    ``,
  ];
  if (diff.draft.scaffold.length) {
    lines.push(`## AI 稿的结构行（${diff.draft.scaffold.length} 行）`, ``, ...diff.draft.scaffold.map((item) => `- ${plainQuote(item)}`), ``);
  }
  lines.push(`## 定稿里没有的句子（${diff.removed.length} 句）`, ``, ...diff.removed.map((item) => `- ${plainQuote(item)}`), ``);
  lines.push(`## AI 稿里没有的句子（${diff.added.length} 句）`, ``, ...diff.added.map((item) => `- ${plainQuote(item)}`), ``);
  lines.push(
    `## 改写的句子（${diff.reworked.length} 句，定稿 ← AI 稿里最接近的）`,
    ``,
    ...diff.reworked.flatMap((item) => [`- ${plainQuote(item.final)}`, `  ← ${plainQuote(item.draft)}`]),
    ``,
  );
  return lines.join("\n");
}

// ---- 台账：候选差异记在这里，够数了才提示可以升格 ----

export function countedPairs(candidate) {
  if (candidate.type !== "文风") return [];
  return [...new Set((candidate.evidence || []).filter((item) => item.editor === "老潘").map((item) => item.pair))];
}

export function candidateStatus(candidate) {
  if (candidate.retired_at) return "已退役";
  if (candidate.promoted_at) return "已升格";
  return countedPairs(candidate).length >= PROMOTE_MIN_PAIRS ? "可升格" : "候选";
}

export function formatLedger(ledger) {
  const candidates = ledger.candidates || [];
  const order = ["可升格", "候选", "已升格", "已退役"];
  const lines = [
    `# 成对学习台账`,
    ``,
    `这份文件由 \`node content-agentic/bin/pair.mjs\` 生成，不要手改；要改就改 ledger.json 或重跑命令。`,
    ``,
    `一类差异要在 ${PROMOTE_MIN_PAIRS} 对样本里出现才提示可以升格，只数老潘本人改的文风类差异。客户改的、混合的只当旁证。`,
    `“可升格”只是够数了。写进规则之前，先在 20 篇核心样本上数一遍，数出来的结果填在升格记录里。`,
    ``,
  ];
  for (const status of order) {
    const group = candidates.filter((item) => candidateStatus(item) === status);
    if (!group.length) continue;
    lines.push(`## ${status}（${group.length}）`, ``);
    for (const item of group) {
      const counted = countedPairs(item);
      lines.push(`### ${item.label}`, ``);
      lines.push(`- 代号：${item.id}｜类型：${item.type}｜计数：${counted.length} 对（${counted.join("、") || "无"}）｜首次记录：${item.created_at}`);
      if (item.core_check && !item.promoted_at) lines.push(`- 核心样本核对（升格前）：${plainQuote(item.core_check)}`);
      if (item.promoted_at) lines.push(`- 升格：${item.promoted_at}，写进 ${item.promoted_to}。核心样本核对：${plainQuote(item.core_check)}`);
      if (item.retired_at) lines.push(`- 退役：${item.retired_at}，${plainQuote(item.retired_reason)}`);
      for (const evidence of item.evidence || []) {
        const side = item.type === "文风" && evidence.editor !== "老潘" ? "，旁证" : "";
        lines.push(`- ${evidence.date}｜${evidence.pair}（${evidence.editor}改${side}）：${plainQuote(evidence.what)}`);
        if (evidence.draft_quote) lines.push(`  - AI 稿："${plainQuote(evidence.draft_quote).replace(/"/g, "'")}"`);
        if (evidence.final_quote) lines.push(`  - 定稿："${plainQuote(evidence.final_quote).replace(/"/g, "'")}"`);
      }
      lines.push(``);
    }
  }
  if (!candidates.length) lines.push(`还没有记录。`, ``);
  return lines.join("\n");
}
