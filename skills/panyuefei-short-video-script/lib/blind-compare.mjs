// 盲比：把待审稿和 2 篇同嗓音的核心样本剥成纯口播、打乱编号，交给一个没有任务上下文的评审，
// 让它挑“最不像另外两篇作者写的那一篇”。分数管硬伤，盲比管像不像。
// 这里只做打包和揭晓；评审由主控另起独立上下文完成，评审看不到 key。

import crypto from "node:crypto";
import { splitScriptLayers } from "./script-integrity.mjs";
import { loadCoreIndex, readCoreSample } from "./style-fingerprint.mjs";

export const VOICES = ["实测亲历", "个人宣言", "热点爆发"];
export const LABELS = ["A", "B", "C"];
// 判定分三档，口径来自 2026-11-14 的校准（121 轮，明细在 memory/workflow-memory.md）：
// 核心样本自己当待审稿，71 轮里被认出 26 轮，光看“认没认出”分不开真稿和 AI 稿；
// AI 稿 50 轮里被认出 48 轮，其中 35 轮把握高；核心样本“认出且把握高”只有 3 轮（349 两轮、25 一轮）。
// 单看一轮“把握高”会误伤 25，所以不通过要两个条件同时成立。
// fail：至少 2 轮，每一轮都被认出，其中至少一轮把握高。
// doubt：没到 fail，但有一轮被认出且把握高，或被认出的轮数超过三分之一（三选一瞎猜也中三分之一）。
// pass：其余。
export const DOUBT_RATIO = 1 / 3;
export const VERDICT_LABELS = { pass: "通过", doubt: "存疑", fail: "不通过" };

export function decideVerdict({ complete, judged, caught, caughtHigh }) {
  if (!complete || !judged) return "";
  if (judged >= 2 && caught === judged && caughtHigh > 0) return "fail";
  return caughtHigh > 0 || caught / judged > DOUBT_RATIO ? "doubt" : "pass";
}

export function createRng(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rng) {
  const result = [...list];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

// 剥掉会泄露来源的排版：画面备注、标题和发布文案、来源备注、空行、Markdown 加粗、引号样式。
// 句子中间的全角括号也去掉：定稿里常夹着“（口播）”“（现场录音02:27:42。）”这类拍摄记号，AI 稿没有，
// 留着的话评审认的是记号，不是写法。句子和断行不动，断行本身是写法的一部分。
// 行首“房东口述参考：”这类说话人标签只留人名：“参考”是给拍摄留的记号，会被评审当成“事先拟好的台词”。
function stripInlineParens(line) {
  let text = line.replace(/^([^，。！？:："]{1,6}?)(?:口述|口播)?参考[:：]/, "$1：");
  for (let pass = 0; pass < 3 && /（[^（）]*）/.test(text); pass += 1) text = text.replace(/（[^（）]*）/g, "");
  return text.trim();
}

export function toBlindText(script) {
  const cleaned = String(script || "").replace(/【(?:数据|信息)?来源[:：][^】]*】/g, "");
  const lines = splitScriptLayers(cleaned)
    .spoken_text.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const tailStart = Math.max(0, lines.length - 12);
  const sourceAt = lines.findIndex(
    (line, index) => index >= tailStart && /^(?:来源备注|参考来源|数据来源|信息来源|信源)[:：]/.test(line),
  );
  return (sourceAt === -1 ? lines : lines.slice(0, sourceAt))
    .map((line) => stripInlineParens(line.replace(/\*\*/g, "").replace(/[“”]/g, '"')))
    .filter(Boolean)
    .join("\n");
}

export function blindHash(script) {
  return crypto.createHash("sha256").update(toBlindText(script)).digest("hex").slice(0, 16);
}

// 每轮挑 2 篇对标稿：同嗓音是硬条件，同形态、同商单属性的排在前面，同一档内随机；各轮尽量不重复。
// core.json 里 blind_ref 为 false 的不进池子：校准里只有这几篇在 AI 稿在场时被评审挑出来、替 AI 稿挡了枪。
export function pickReferencePairs({ voice, form = "", commercial = null, exclude = [], rounds = 1, rng, index = loadCoreIndex() }) {
  if (!VOICES.includes(voice)) throw new Error(`--voice 只能是：${VOICES.join("、")}`);
  const pool = index.items.filter(
    (item) => item.stats !== false && item.blind_ref !== false && item.voice === voice && !exclude.includes(item.seq),
  );
  if (pool.length < 2) {
    throw new Error(`“${voice}”只有 ${pool.length} 篇可用的核心样本，做不了盲比。改为和这篇并排对读。`);
  }
  const rank = (item) => (form && item.form === form ? 2 : 0) + (commercial !== null && item.commercial === commercial ? 1 : 0);
  const ordered = shuffle(pool, rng).sort((a, b) => rank(b) - rank(a));
  const pairs = [];
  for (let round = 0; round < rounds; round += 1) {
    pairs.push([ordered[(round * 2) % ordered.length].seq, ordered[(round * 2 + 1) % ordered.length].seq]);
  }
  return pairs;
}

export function buildRound({ round, candidateText, refs, rng, verdictFile = "" }) {
  const entries = shuffle(
    [{ source: "candidate", text: candidateText }, ...refs.map((seq) => ({ source: seq, text: toBlindText(readCoreSample(seq)) }))],
    rng,
  );
  const labels = {};
  entries.forEach((entry, index) => {
    labels[LABELS[index]] = entry.source;
  });
  return {
    round,
    labels,
    candidate_label: LABELS[entries.findIndex((entry) => entry.source === "candidate")],
    prompt: formatRoundPrompt(round, entries, verdictFile),
  };
}

function formatRoundPrompt(round, entries, verdictFile) {
  return [
    `# 盲比评审 第 ${round} 轮`,
    ``,
    `你是一位读稿很细的编辑。下面有三篇短视频口播稿，编号 A、B、C，题材各不相同。画面备注、标题和发布文案都已去掉，只留口播。`,
    ``,
    `已知：三篇里至少有两篇出自同一位作者，是他本人认可的定稿。剩下一篇可能是别人或 AI 模仿他写的，也可能同样是他本人写的。`,
    ``,
    `只看写法，不看题材、产品和长短：这个人怎么开口，主语是谁，句子怎么断，情绪怎么起落，证据从哪里来，怎么收尾。`,
    ``,
    `要你做四件事：`,
    `1. 选出最不像另外两篇作者写的那一篇。必须选一篇。`,
    `2. 给出把握：高、中、低。三篇看不出明显差别时选“低”。`,
    `3. 从被选中的那篇里摘 3 到 5 句最露馅的原句，逐字照抄，不要改写。每句用一句话说明它和另外两篇的哪种写法相反。`,
    `4. 被选中的那篇要改得像另外两篇，缺哪些只有作者本人才给得出的东西（亲手做过的事、花掉的钱、别人的原话、现场细节）？列 1 到 3 条，说具体。`,
    ``,
    `只根据下面三篇文字判断。不要读取、搜索或打开任何别的文件，也不要上网查。`,
    ``,
    `结果是一个 JSON，格式如下：`,
    `{"odd_one":"A","confidence":"高","tells":[{"quote":"原句","why":"理由"}],"missing":["缺的东西"]}`,
    ``,
    verdictFile ? `把这个 JSON 写入文件 ${verdictFile}，然后在回复里只输出同一个 JSON，不要别的文字。` : `只输出这个 JSON，不要别的文字。`,
    ``,
    ...entries.flatMap((entry, index) => [`## ${LABELS[index]}`, ``, entry.text, ``]),
  ].join("\n");
}

// 评审的回复里取第一个 JSON 对象；容忍代码块围栏和前后多余的话。
export function parseVerdict(text) {
  const raw = String(text || "");
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("评审回复里没有 JSON。");
  let data;
  try {
    data = JSON.parse(body.slice(start, end + 1));
  } catch (error) {
    throw new Error(`评审回复的 JSON 解析失败：${error.message}`);
  }
  const picked = String(data.odd_one || "").trim().toUpperCase();
  if (!LABELS.includes(picked)) throw new Error(`评审没有在 A、B、C 里选一篇（odd_one=${JSON.stringify(data.odd_one)}）。`);
  const confidence = ["高", "中", "低"].find((level) => String(data.confidence || "").includes(level)) || "";
  const tells = (Array.isArray(data.tells) ? data.tells : [])
    .map((item) => ({ quote: String(item?.quote || "").trim(), why: String(item?.why || "").trim() }))
    .filter((item) => item.quote);
  const missing = (Array.isArray(data.missing) ? data.missing : []).map((item) => String(item).trim()).filter(Boolean);
  return { picked, confidence, tells, missing };
}

const compactQuote = (text) => String(text || "").replace(/[\s"“”]/g, "");

// key: pack 时写下的对照表；verdicts: { [round]: 评审回复原文 }；candidateText: 待审稿的盲比文本。
export function scoreRounds({ key, verdicts, candidateText }) {
  const haystack = compactQuote(candidateText);
  const rounds = key.rounds.map((entry) => {
    const text = verdicts[entry.round];
    if (!text) return { round: entry.round, refs: entry.refs, judged: false };
    const verdict = parseVerdict(text);
    const caught = verdict.picked === entry.candidate_label;
    return {
      round: entry.round,
      refs: entry.refs,
      judged: true,
      picked: verdict.picked,
      picked_source: entry.labels[verdict.picked],
      caught,
      confidence: verdict.confidence,
      // 只有选中的是待审稿时，摘的句子才是待审稿的；逐条核对是不是原文，评审改写过的标出来。
      tells: caught ? verdict.tells.map((item) => ({ ...item, verbatim: haystack.includes(compactQuote(item.quote)) })) : [],
      missing: caught ? verdict.missing : [],
    };
  });
  const judged = rounds.filter((item) => item.judged);
  const caught = judged.filter((item) => item.caught).length;
  const caughtHigh = judged.filter((item) => item.caught && item.confidence === "高").length;
  const complete = judged.length === key.rounds.length;
  return {
    total: key.rounds.length,
    judged: judged.length,
    caught,
    caught_high: caughtHigh,
    complete,
    verdict: decideVerdict({ complete, judged: judged.length, caught, caughtHigh }),
    rounds,
  };
}

export function summarizeBlind(result) {
  if (!result.judged) return "还没有评审结果。";
  const head = `${result.judged} 轮里被认出 ${result.caught} 轮`;
  if (!result.complete) return `${head}，还有 ${result.total - result.judged} 轮没评。`;
  const high = result.caught_high ? `，其中 ${result.caught_high} 轮把握高` : "";
  if (result.verdict === "fail") return `${head}${high}：不通过。照露馅句回修，缺的素材找老潘要。`;
  if (result.verdict === "doubt") {
    return `${head}${high}：存疑，不等于通过。核心样本自己上场也有四成落在这一档，同一篇重测也会变档；先读露馅句，拿不准就换一组对标稿重跑。`;
  }
  return `${head}：通过。只说明评审没挑出它，不等于老潘认。`;
}

// 审核区块里的那一行。blind 是 status.json 的 blind_compare；stale 表示做完盲比之后稿子又改过。
// 行首固定，reveal --write 靠它找到这一行并换成最新结果。
export const BLIND_LINE_PREFIX = "- 盲比（像不像，只提示不计分）：";

export function formatBlindLine(blind, { stale = false } = {}) {
  if (!blind) {
    return `${BLIND_LINE_PREFIX}还没做。分数过线不等于像潘越飞。跑 node content-agentic/bin/blind.mjs pack <run> --voice <嗓音>，一轮交给一个独立子代理，评完 reveal <run> --write。热点爆发只有一篇核心样本，做不了盲比，改为并排对读。`;
  }
  if (stale || blind.stale || blind.verdict === "stale") {
    return `${BLIND_LINE_PREFIX}上一次是改稿之前做的，不算数。重新 pack（加 --force）。`;
  }
  return `${BLIND_LINE_PREFIX}对标${blind.voice || "核心样本"}，${summarizeBlind(blind)}${blind.complete ? "明细在 blind/result.md。" : ""}`;
}
