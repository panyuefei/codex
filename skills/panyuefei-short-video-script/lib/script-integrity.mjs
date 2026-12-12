import crypto from "node:crypto";

function normalizeLineEndings(text) {
  return String(text || "").replace(/\r\n?/g, "\n");
}

function fullwidthParenBalance(text) {
  let balance = 0;
  let minBalance = 0;
  for (const char of String(text || "")) {
    if (char === "（") balance += 1;
    if (char === "）") balance -= 1;
    minBalance = Math.min(minBalance, balance);
  }
  return { balance, minBalance };
}

// 发布包字段（标题、封面、发布文案、话题）不是口播。260 篇去重定稿里有 160 篇把它们写在脚本头部，
// Agent 自己的输出则习惯附在尾部。只在全文首尾各 12 个非空行内识别，避免误伤正文。
// 规则与 corpus/_work/parse.py 保持一致，改这里时两边一起改。
// 真实写法很散：“标题：”“备选标题”“【备选发布文案】”“标题文案1：”“发布文案候选2：”。
// 带冒号，或者整行只有这个词，才算字段名。
const PACKAGE_KEY =
  /^【?((?:备选|候选|视频号|视频|大|主|副|封面|封标)*(?:标题|封面|发布文案|文案|简介|话题|标签|tags?)(?:文案|候选|备选)?)】?\s*[\d一二三四]*\s*(?:[:：]\s*(.*))?$/i;
// “正文：”“【口播稿】”这类独占行是口播的起点，它前面的都不是口播。
const BODY_MARK = /^【?(?:口播稿|口播正文|口播|正文|脚本正文)】?\s*[:：]?$/;
const HASHTAG = /#[^\s#]{2,}/g;
const SEPARATOR = /^[—\-_=－–]{3,}$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const PACKAGE_HEADING = /标题|发布文案|封面|标签|话题|tags?\b/i;
const VISUAL_HEADING = /画面|分镜|镜头|素材清单/;
const VISUAL_WORD = /镜头|画面|特写|字幕|上屏|切|拍|素材|口播|特效|aigc|花字|转场|空镜|录屏|实拍|展示|快剪|快滑|运镜|音效|字效/i;

function stripMarkup(trimmed) {
  return trimmed
    .replace(/^(?:>\s*)+/, "")
    .replace(/^(?:[-*+]|\d+[.、])\s+/, "")
    .replace(/\*\*/g, "")
    .trim();
}

function isHashtagLine(plain) {
  const tags = plain.match(HASHTAG) || [];
  if (tags.length >= 2) return true;
  return tags.length === 1 && plain.replace(HASHTAG, "").trim().length === 0;
}

// 返回每一行的归属："package"（发布包）、"visual"（画面清单小节）、"tail"（文末重复清单）、
// "skip"（分隔线/小标题）或 ""（待定）。
function classifyStructure(lines) {
  const flags = new Array(lines.length).fill("");
  const plain = lines.map((line) => stripMarkup(line.trim()));
  const nonEmpty = [];
  lines.forEach((line, index) => {
    if (line.trim()) nonEmpty.push(index);
  });

  // Markdown 小标题不是口播；“候选标题/发布文案/画面设计”小节下面的内容也不是。
  let mode = "";
  for (const index of nonEmpty) {
    const trimmed = lines[index].trim();
    const heading = trimmed.match(HEADING);
    if (heading) {
      flags[index] = "skip";
      if (PACKAGE_HEADING.test(heading[1])) mode = "package";
      else if (VISUAL_HEADING.test(heading[1]) && !/口播|正文|脚本/.test(heading[1])) mode = "visual";
      else mode = "";
      continue;
    }
    if (SEPARATOR.test(trimmed)) {
      flags[index] = "skip";
      continue;
    }
    if (mode) flags[index] = mode;
  }

  const head = nonEmpty.slice(0, 12);
  const tail = nonEmpty.slice(-12).filter((index) => !head.includes(index) || nonEmpty.length <= 12);
  const isKey = (index) => PACKAGE_KEY.test(plain[index]);
  const compact = (text) => text.replace(/\s+/g, "");

  // 头部：前 5 个非空行里出现“标题：/发布文案：”，就把直到最后一条话题行或分隔线的整块算作发布包。
  const headKeys = head.filter(isKey);
  const bodyMark = head.find((index) => BODY_MARK.test(plain[index]));
  if (bodyMark !== undefined) {
    flags[bodyMark] = "skip";
    for (const index of nonEmpty) {
      if (index >= bodyMark) break;
      if (!flags[index]) flags[index] = "package";
    }
  } else if (headKeys.length && nonEmpty.indexOf(headKeys[0]) < 5) {
    const closers = head.filter((index) => isHashtagLine(plain[index]) || SEPARATOR.test(lines[index].trim()));
    if (closers.length) {
      const end = closers[closers.length - 1];
      for (const index of nonEmpty) {
        if (index > end) break;
        if (!flags[index]) flags[index] = "package";
      }
    } else {
      for (const index of headKeys) {
        flags[index] = "package";
        const key = plain[index].match(PACKAGE_KEY);
        const inline = (key[2] || "").trim().length > 0;
        const isCopy = /文案|简介/.test(key[1]);
        let budget = (isCopy ? 6 : 3) - (inline ? 1 : 0);
        for (let cursor = index + 1; cursor < lines.length && budget > 0; cursor += 1) {
          const text = lines[cursor].trim();
          if (!text) {
            if (inline || budget < (isCopy ? 6 : 3)) break;
            continue;
          }
          if (isKey(cursor)) break;
          if (!isCopy && (text.length > 28 || /[。；]$/.test(text))) break;
          flags[cursor] = "package";
          budget -= 1;
        }
      }
    }
  }

  // 尾部：最后 12 个非空行里出现“标题：/发布文案：”，从那一行到结尾都是发布包。
  const tailKey = tail.find(isKey);
  if (tailKey !== undefined && nonEmpty.length > 12) {
    for (const index of nonEmpty) if (index >= tailKey && flags[index] !== "skip") flags[index] = "package";
  }
  // 尾部的 Markdown 表格行（“|标题|……|”）是发布包表格，不是口播。
  for (const index of tail) {
    if (!flags[index] && nonEmpty.length > 12 && /^\|.*\|$/.test(lines[index].trim())) flags[index] = "package";
  }

  for (const index of new Set([...head, ...tail])) {
    if (!flags[index] && isHashtagLine(plain[index])) flags[index] = "package";
  }

  // 后半篇分隔线之后如果只是把前面的句子再抄一遍（常见于“以上内容都是原音”清单），不重复计入口播。
  // 必须过半的行能在前文找到才算；分隔线后面是正文下半段的稿子很多，不能一刀切。
  const half = nonEmpty[Math.floor(nonEmpty.length / 2)] ?? 0;
  const cut = nonEmpty.find((index) => index > half && SEPARATOR.test(lines[index].trim()));
  if (cut !== undefined) {
    const before = compact(lines.slice(0, cut).join(""));
    const after = nonEmpty.filter((index) => index > cut && compact(lines[index]).length >= 8);
    const repeated = after.filter((index) => before.includes(compact(lines[index]).slice(0, 10))).length;
    if (after.length >= 2 && repeated / after.length >= 0.5) {
      for (const index of nonEmpty) if (index > cut) flags[index] = "tail";
    }
  }
  return flags;
}

// 潘越飞本人和团队标画面有四种写法：独占行的（……）、【素材】、[潘老素材]、(半角括号)。
// 后三种只认单行、整行只有一对括号的情况；全角括号另外支持跨行和嵌套。
function isBracketVisualLine(trimmed) {
  return (
    /^【[^】]*】[。.，,；;]?$/.test(trimmed) ||
    /^\[[^\]]*\][。.，,；;]?$/.test(trimmed) ||
    /^\([^)]*\)[。.，,；;]?$/.test(trimmed)
  );
}

// 句子写完后紧跟的拍摄指示：“……比听老婆的还多！（特写，logo 上屏）”。只在括号里出现拍摄用词时才拆，
// WOLED（白光OLED）这类解释不受影响。
function splitTrailingVisual(trimmed) {
  const match = trimmed.match(/^(.*?[。！？!?…”"」，,：:])\s*(（[^（）]{6,}）|【[^】]{4,}】)$/);
  if (!match || !VISUAL_WORD.test(match[2])) return null;
  return { spoken: match[1], visual: match[2] };
}

// ima 导出的定稿有两处排版残留：首行一个孤立的数字，Word 的标题样式变成了 “# ”。
// 那是排版不是结构，去掉记号、保留文字（corpus/_work/parse.py 的 split 开头做的是同一件事）。
// 不处理的话，“# 标题：”会被当成发布包小节的开头，后面没有别的小标题收尾，整篇正文都算进发布包。
// 只认“首行孤立数字”这个记号：AI 工作台稿里的 Markdown 小标题是真结构，不能动。
function stripImaExportMarks(text) {
  if (!/^\s*\d\n/.test(text)) return text;
  return text.replace(/^(\s*)\d(?=\n)/, "$1").replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
}

export function splitScriptLayers(script) {
  const lines = stripImaExportMarks(normalizeLineEndings(script).replace(/\u000b/g, "\n")).split("\n");
  const flags = classifyStructure(lines);
  const spokenLines = [];
  const visualNotes = [];
  const malformedVisualNotes = [];
  const packageLines = [];
  const tailLines = [];
  // 正文 = 口播 + 画面备注，按原顺序；不含发布包头部、小标题和文末重复清单。
  // 看开头、看段落的检查都要用它，否则 200 多字的标题和发布文案会被当成“开头”。
  const bodyLines = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      spokenLines.push("");
      bodyLines.push("");
      continue;
    }
    if (!["skip", "tail", "package"].includes(flags[index])) bodyLines.push(line);

    if (flags[index] === "skip") continue;
    if (flags[index] === "tail") {
      tailLines.push(trimmed);
      continue;
    }
    if (flags[index] === "package") {
      packageLines.push(trimmed);
      continue;
    }
    if (flags[index] === "visual") {
      visualNotes.push(trimmed);
      continue;
    }

    if (isBracketVisualLine(trimmed)) {
      visualNotes.push(trimmed);
      continue;
    }

    // 画面备注通常独占一行，但不一定和正文之间留空行。按“独占行/块”识别，
    // 这样既不会把剪辑备注算入口播，也不会误删 WOLED（白光 OLED）这类
    // 句内技术解释。
    if (trimmed.startsWith("（")) {
      const block = [trimmed];
      let state = fullwidthParenBalance(trimmed);
      let cursor = index;
      while (state.balance > 0 && cursor + 1 < lines.length) {
        cursor += 1;
        block.push(lines[cursor].trim());
        state = fullwidthParenBalance(block.join("\n"));
      }
      const candidate = block.join("\n");
      if (state.balance === 0 && state.minBalance >= 0 && candidate.endsWith("）")) {
        visualNotes.push(candidate);
        index = cursor;
        continue;
      }
      // “（对话画面））”这种多敲了一个右括号的单行，仍然是画面备注，不算口播，也不影响字数。
      if (block.length === 1 && /^（[^（）]+）{2,}$/.test(trimmed)) {
        visualNotes.push(candidate);
        continue;
      }
      // “（滑动展示提示词，快滑），后面我就是一个劲 pua 它，”：画面备注写在行首，口播接在同一行。
      // 行首这对括号是拍摄指示，后半句才是口播。
      const leading = block.length === 1 && trimmed.match(/^(（[^（）]{4,}）)[，,。：:\s]*(\S.*)$/);
      if (leading && fullwidthParenBalance(leading[2]).balance === 0 && fullwidthParenBalance(leading[2]).minBalance >= 0) {
        visualNotes.push(leading[1]);
        spokenLines.push(leading[2]);
        continue;
      }
      malformedVisualNotes.push(candidate);
      spokenLines.push(...block);
      index = cursor;
      continue;
    }

    const state = fullwidthParenBalance(trimmed);
    if (state.balance !== 0 || state.minBalance < 0) {
      malformedVisualNotes.push(trimmed);
      spokenLines.push(line);
      continue;
    }

    const trailing = splitTrailingVisual(trimmed);
    if (trailing) {
      spokenLines.push(trailing.spoken);
      visualNotes.push(trailing.visual);
      continue;
    }
    spokenLines.push(line);
  }

  const spokenText = spokenLines
    .join("\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .join("\n\n");

  return {
    spoken_text: spokenText,
    body_text: bodyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    visual_notes: visualNotes,
    malformed_visual_notes: malformedVisualNotes,
    package_lines: packageLines,
    tail_lines: tailLines,
  };
}

// 工作台里取终稿的唯一入口。旧的 extractBlock 遇到下一个独占行【……】就截断，
// 终稿里只要有一条【素材】画面备注，后半篇就丢了。
export function extractFinalScript(workbench) {
  const text = normalizeLineEndings(workbench);
  const strict = text.match(/【终稿】[ \t]*\n([\s\S]*?)(?=\n## (?:画面设计|审核))/);
  if (strict) return strict[1].trim();
  const start = text.indexOf("【终稿】");
  if (start === -1) return "";
  const after = text.slice(start + 4);
  const next = after.search(/\n## /);
  return (next === -1 ? after : after.slice(0, next)).trim();
}

// 口播字数口径：老潘 2026-11-13 明确“1200 字左右”。他圈定的 19 篇核心口播稿中位 1171 字、
// 范围 866–1497（corpus/core/fingerprint.json）；全量 259 篇去重定稿中位 1101 字。
export const SPOKEN_CHAR_DEFAULTS = Object.freeze({
  target: 1200,
  min: 1000, // 建议区间下沿
  soft_max: 1400, // 建议区间上沿
  hard_min: 850, // 低于此值主笔拒写、审核重扣
  hard_max: 1600, // 高于此值主笔拒写、审核重扣
});

// 任务目录的 constraints.json 可以覆盖 min/target/soft_max；硬线跟着区间走，不能比区间更严。
export function resolveSpokenCharTarget(constraints = {}) {
  const config = constraints?.spoken_char_target || {};
  const pick = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  const custom = Object.keys(config).length > 0;
  const min = pick(config.min, SPOKEN_CHAR_DEFAULTS.min);
  const softMax = pick(config.soft_max, Math.max(SPOKEN_CHAR_DEFAULTS.soft_max, min));
  const target = pick(config.target, custom ? Math.round((min + softMax) / 2) : SPOKEN_CHAR_DEFAULTS.target);
  return {
    custom,
    min,
    target,
    soft_max: softMax,
    hard_min: pick(config.hard_min, Math.min(SPOKEN_CHAR_DEFAULTS.hard_min, Math.round(min * 0.85))),
    hard_max: pick(config.hard_max, Math.max(SPOKEN_CHAR_DEFAULTS.hard_max, Math.round(softMax * 1.15))),
  };
}

function countNonWhitespace(text) {
  return [...String(text || "").replace(/\s+/g, "")].length;
}

export function analyzeScriptMetrics(script) {
  const layers = splitScriptLayers(script);
  return {
    spoken_chars: countNonWhitespace(layers.spoken_text),
    visual_note_chars: countNonWhitespace(layers.visual_notes.join("\n")),
    visual_note_count: layers.visual_notes.length,
    package_chars: countNonWhitespace(layers.package_lines.join("\n")),
    package_line_count: layers.package_lines.length,
    tail_chars: countNonWhitespace(layers.tail_lines.join("\n")),
    malformed_visual_note_count: layers.malformed_visual_notes.length,
    malformed_visual_notes: layers.malformed_visual_notes,
    spoken_text: layers.spoken_text,
    body_text: layers.body_text,
  };
}

function canonicalVerbatim(text) {
  return normalizeLineEndings(text)
    .trim()
    .replace(/([A-Za-z0-9])\s+(?=[A-Za-z0-9])/g, "$1\u0000")
    .replace(/\s+/g, "")
    .replace(/\u0000/g, " ");
}

function canonicalExactLayout(text) {
  return normalizeLineEndings(text).trim();
}

function canonicalSpokenOnly(text) {
  return canonicalVerbatim(text).replace(/[，。！？；：、“”‘’（）()\[\]《》〈〉,.!?;:'"-]/g, "");
}

function canonicalize(text, mode = "verbatim") {
  if (mode === "exact_layout") return canonicalExactLayout(text);
  if (mode === "spoken_only") return canonicalSpokenOnly(text);
  return canonicalVerbatim(text);
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function occurrenceIndexes(haystack, needle) {
  if (!needle) return [];
  const indexes = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index === -1) break;
    indexes.push(index);
    cursor = index + Math.max(needle.length, 1);
  }
  return indexes;
}

export function verifyLockedSegments(script, lockedSegments = []) {
  const segments = Array.isArray(lockedSegments) ? lockedSegments : [];
  const spokenText = splitScriptLayers(script).spoken_text;
  const canonicalScripts = new Map();
  let cursor = 0;
  const results = [];

  for (const [position, segment] of segments.entries()) {
    const mode = segment.mode || "verbatim";
    if (!canonicalScripts.has(mode)) canonicalScripts.set(mode, canonicalize(spokenText, mode));
    const canonicalScript = canonicalScripts.get(mode);
    const expected = canonicalize(segment.text || "", mode);
    const indexes = occurrenceIndexes(canonicalScript, expected);
    const orderedIndex = indexes.find((index) => index >= cursor);
    let status = "matched";
    if (!expected) status = "empty_lock";
    else if (!indexes.length) status = "missing_or_changed";
    else if (orderedIndex === undefined) status = "out_of_order";
    else if (indexes.length > 1 && segment.allow_duplicate !== true) status = "duplicate";

    if (status === "matched") cursor = orderedIndex + expected.length;
    results.push({
      id: segment.id || `locked_${position + 1}`,
      source: segment.source || "locked_text",
      mode,
      status,
      occurrences: indexes.length,
      expected_hash: sha256(expected),
    });
  }

  const failures = results.filter((result) => result.status !== "matched");
  return {
    required: segments.length > 0,
    ok: failures.length === 0,
    checked: segments.length,
    matched: results.length - failures.length,
    failures,
    results,
  };
}

export function analyzeContentBudget(script, budget = {}) {
  const metrics = analyzeScriptMetrics(script);
  const anchor = String(budget.brand_start_anchor || "").trim();
  if (!anchor) return { configured: false, available: false };

  const spoken = metrics.spoken_text;
  const index = spoken.indexOf(anchor);
  if (index === -1) {
    return {
      configured: true,
      available: false,
      reason: "brand_start_anchor_not_found",
      anchor,
    };
  }

  const editorialChars = countNonWhitespace(spoken.slice(0, index));
  const brandChars = countNonWhitespace(spoken.slice(index));
  const total = Math.max(editorialChars + brandChars, 1);
  const brandRatio = brandChars / total;
  const editorialRatio = editorialChars / total;
  const brandMax = Number(budget.brand_max_ratio);
  const editorialMin = Number(budget.editorial_min_ratio);
  const failed =
    (Number.isFinite(brandMax) && brandRatio > brandMax) ||
    (Number.isFinite(editorialMin) && editorialRatio < editorialMin);

  return {
    configured: true,
    available: true,
    anchor,
    editorial_chars: editorialChars,
    brand_chars: brandChars,
    total_spoken_chars: total,
    editorial_ratio: editorialRatio,
    brand_ratio: brandRatio,
    brand_max_ratio: Number.isFinite(brandMax) ? brandMax : null,
    editorial_min_ratio: Number.isFinite(editorialMin) ? editorialMin : null,
    failed,
  };
}

export function auditScriptConstraints(script, constraints = {}) {
  const metrics = analyzeScriptMetrics(script);
  const locks = verifyLockedSegments(script, constraints.locked_segments || []);
  const budget = analyzeContentBudget(script, constraints.content_budget || {});
  return { metrics, locks, budget };
}
