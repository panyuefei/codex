// 风格指纹：把一篇口播稿量成几个数字和几个“有没有”，再和老潘圈定的核心样本对照。
// 只提示，不计分。分数管得住事实、合规和结构，管不住“像不像潘越飞”；像不像要拿核心样本比。
// 基线由 bin/fingerprint.mjs --rebuild 从 corpus/core/*.txt 现算，写到 corpus/core/fingerprint.json。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeScriptMetrics } from "./script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CORE_DIR = path.join(rootDir, "corpus", "core");
export const BASELINE_PATH = path.join(CORE_DIR, "fingerprint.json");

const countWord = (text) => (text.match(/[\u4e00-\u9fa5A-Za-z0-9]/g) || []).length;
const median = (list) => {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

// 气口：一口气说完的一小截，逗号、顿号、句号、换行都算断点。
// 老潘原始提示词里“每句不超过 15 字”的“句”，量出来对应的是气口，不是整句。
export function splitClauses(text) {
  return String(text || "")
    .split(/[。！？!?…\n，,；;：:、—]+/)
    .map((item) => item.replace(/["“”‘’「」《》\s]/g, ""))
    .filter((item) => countWord(item) > 0);
}

export function splitSentences(text) {
  return String(text || "")
    .split(/[。！？!?…\n]+/)
    .map((item) => item.trim())
    .filter((item) => countWord(item) > 0);
}

// “有没有”类指纹。每一条都对应核心样本里反复出现的写法，括号里是它在 20 篇里的样子。
export const MARKERS = [
  {
    id: "self_action",
    label: "我亲手干了一件事",
    hint: "要有“我花了/我拉着/我刚搓完/我飞了”这种真动作，产品和道理排在它后面。",
    // 正则认不出“这件事是不是真的”，只能数第一人称动作句；至少 2 处才算。
    test: (text) =>
      (text.match(/我(?:们)?[^，。！？!?\n我]{0,4}(?:花|买|做|搓|拉|飞|试|去|跑|拍|带|翻|问|充|冲|改|关|建|逛|敲|让|把|听|找|发|写|学|装|戴|站|坐|拿|打开|上传|扔|塞|刷|抢|理|对了)/g) || [])
        .length >= 2,
  },
  {
    id: "low_identity",
    label: "低姿态落在具体身份上",
    hint: "文科生、四级没过、小老板、丈夫、父亲，选一个本题真用得上的；不是泛泛说“我也不懂”。",
    pattern:
      /文科生|小白|学渣|四级|门外汉|不懂代码|看不懂|老婆|儿子|女儿|闺女|孩子|我父亲|我爸|我妈|我自己做公司|我做公司|我们公司|我手上有.{0,4}家公司|创始人|创办|零花钱/,
  },
  {
    id: "self_corrected",
    label: "被打脸的是我自己",
    hint: "反常识的主语用“我以为/我一开始不信/我才明白”，少用“你以为的 X 其实是 Y”。",
    pattern: /我以为|我一开始是?不信|我本来|我原以为|我还真以为|没想到|才明白|才反应过来|我突然意识到|把我整懵|想得挺美|我人都看愣/,
  },
  {
    id: "cost",
    label: "说出自己的代价",
    hint: "花了多少钱、熬了多久、赔了什么。数字要是自己的。",
    pattern: /我花了|花了?(?:将近|差不多)?[\d一二两三四五六七八九十百千万几]+(?:块|万|美金|美元|元)|[\d一二两三四五六七八九十百千万几]+块钱|门票钱|充值|心疼|蹉跎|代价|熬了/,
  },
  {
    id: "boundary",
    label: "主动说边界",
    hint: "干脆地说它没做什么、我不敢说什么：“它不碰钱，不做账”“我不想把一次体验夸成标准效果”。",
    pattern:
      /它没(?:有)?替|它不(?:碰|做|替|会)|不替我|老实说|说实话|我不想把|我不说|不现实|骗人的|当然会|当然，|当然。|不代表|不等于|不敢说|还不能|还做不到|说不慌是假的/,
  },
  {
    id: "quoted_voice",
    label: "有别人的原话或现场原声",
    hint: "决定性证据常是一句别人的话：财务回的“对，是这样。”、老婆的嘲讽、孩子的抢答。",
    test: (text) => (text.match(/[“"「][^”"」\n]{3,60}[”"」]/g) || []).length >= 2,
  },
  {
    id: "brake",
    label: "有急停短句",
    hint: "情绪靠四五个字的急停，不靠感叹号：“想得挺美。”“糊弄谁呢？”“必须重做啊。”",
    test: (text) =>
      splitSentences(text).filter((item) => {
        const length = countWord(item.replace(/["“”「」]/g, ""));
        return length >= 1 && length <= 5 && !/[，,、：:]/.test(item);
      }).length >= 2,
  },
  {
    id: "particle",
    label: "句尾有语气词",
    hint: "呀、啊、哟、咯、嘛，一篇两三处就够，多了变油。",
    pattern: /[呀啊哟哈咯嘛呗](?:[。！？!?，,\n]|$)/m,
  },
];

export function measureFingerprint(script) {
  const metrics = analyzeScriptMetrics(script);
  const text = metrics.spoken_text;
  const clauses = splitClauses(text).map(countWord);
  const sentences = splitSentences(text);
  const sentenceLengths = sentences.map(countWord);
  const count = (pattern) => (text.match(pattern) || []).length;
  const perThousand = (value) => (metrics.spoken_chars ? Math.round((value / metrics.spoken_chars) * 1000) : 0);
  const wo = count(/我/g);
  const ni = count(/你/g);
  const markers = {};
  for (const marker of MARKERS) markers[marker.id] = marker.test ? marker.test(text) : marker.pattern.test(text);

  return {
    spoken_chars: metrics.spoken_chars,
    visual_note_count: metrics.visual_note_count,
    clause_median: median(clauses),
    clause_within_15_pct: clauses.length ? Math.round((clauses.filter((n) => n <= 15).length / clauses.length) * 100) : 0,
    sentence_median: median(sentenceLengths),
    wo,
    ni,
    dajia: count(/大家/g),
    wo_per_1000: perThousand(wo),
    ni_per_1000: perThousand(ni),
    questions: count(/[？?]/g),
    exclaims: count(/[！!]/g),
    quoted: count(/[“"「][^”"」\n]{3,60}[”"」]/g),
    last_sentence_chars: countWord(sentences.at(-1) || ""),
    wo_in_first_two: /我/.test(sentences.slice(0, 2).join("")),
    markers,
  };
}

const NUMERIC_KEYS = [
  "spoken_chars",
  "visual_note_count",
  "clause_median",
  "clause_within_15_pct",
  "sentence_median",
  "wo_per_1000",
  "ni_per_1000",
  "dajia",
  "questions",
  "exclaims",
  "quoted",
  "last_sentence_chars",
];

// items: [{ seq, fingerprint, stats }]。stats=false 的样本（演讲稿）只留档，不进区间。
export function buildBaseline(items) {
  const used = items.filter((item) => item.stats !== false);
  const ranges = {};
  for (const key of NUMERIC_KEYS) {
    const values = used.map((item) => item.fingerprint[key]).sort((a, b) => a - b);
    ranges[key] = { min: values[0], median: median(values), max: values.at(-1) };
  }
  const markers = {};
  for (const marker of MARKERS) {
    const hit = used.filter((item) => item.fingerprint.markers[marker.id]).map((item) => item.seq);
    markers[marker.id] = { label: marker.label, hit: hit.length, of: used.length, seqs: hit };
  }
  return {
    sample_count: used.length,
    seqs: used.map((item) => item.seq),
    excluded: items.filter((item) => item.stats === false).map((item) => item.seq),
    ranges,
    markers,
    wo_in_first_two: used.filter((item) => item.fingerprint.wo_in_first_two).length,
  };
}

// 读核心样本：ima 导出时把图片 OCR 成了 ![…](…) 混在正文里（039、349），读的时候剥掉，原文件不动。
export function readCoreSample(seq) {
  const file = path.join(CORE_DIR, `${String(seq).padStart(3, "0")}.txt`);
  return fs.readFileSync(file, "utf8").replace(/\r/g, "").replace(/!\[[^\]]*\]\([^)]*\)/gs, "");
}

export function loadCoreIndex() {
  return JSON.parse(fs.readFileSync(path.join(CORE_DIR, "core.json"), "utf8"));
}

export function loadBaseline(filePath = BASELINE_PATH) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// 返回给审核和主笔看的对照结果：数字在不在核心样本范围里，哪些“有没有”缺了。
export function compareWithCore(fingerprint, baseline = loadBaseline()) {
  if (!baseline) {
    return { available: false, summary: "未找到核心样本基线（corpus/core/fingerprint.json），先运行 bin/fingerprint.mjs --rebuild。", outside: [], missing: [] };
  }
  const labels = {
    clause_median: "气口中位字数",
    clause_within_15_pct: "15 字内气口占比(%)",
    sentence_median: "整句中位字数",
    wo_per_1000: "每千字“我”",
    ni_per_1000: "每千字“你”",
    dajia: "“大家”",
    exclaims: "感叹号",
    quoted: "引号原声",
    last_sentence_chars: "末句字数",
  };
  const outside = [];
  for (const [key, label] of Object.entries(labels)) {
    const range = baseline.ranges[key];
    const value = fingerprint[key];
    if (!range) continue;
    if (value < range.min || value > range.max) outside.push({ key, label, value, min: range.min, max: range.max, median: range.median });
  }
  // 核心样本里过半都有的写法，本稿没有，才值得提醒；少数篇才有的不算缺。
  const missing = MARKERS.filter((marker) => {
    const base = baseline.markers[marker.id];
    return base && base.hit / base.of >= 0.5 && !fingerprint.markers[marker.id];
  }).map((marker) => ({ id: marker.id, label: marker.label, hint: marker.hint }));

  const numbers = [
    `气口中位 ${fingerprint.clause_median} 字`,
    `15 字内气口 ${fingerprint.clause_within_15_pct}%`,
    `我/你/大家 ${fingerprint.wo}/${fingerprint.ni}/${fingerprint.dajia}`,
    `引号原声 ${fingerprint.quoted} 处`,
    `感叹号 ${fingerprint.exclaims}`,
    `末句 ${fingerprint.last_sentence_chars} 字`,
  ].join("，");
  const parts = [numbers];
  if (outside.length) {
    parts.push(`超出核心样本范围：${outside.map((item) => `${item.label} ${item.value}（核心 ${item.min}–${item.max}）`).join("；")}`);
  }
  if (missing.length) parts.push(`核心样本常见、本稿没有：${missing.map((item) => item.label).join("、")}`);
  if (!outside.length && !missing.length) parts.push("数字都在核心样本范围内，常见写法都有");
  return { available: true, summary: `${parts.join("。")}。`, outside, missing, sample_count: baseline.sample_count };
}
