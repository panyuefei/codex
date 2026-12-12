#!/usr/bin/env node

// 成对学习：一条任务存"AI 稿 + 定稿"一对，放在一起数出哪些句子留下了、哪些被删了、哪些是新写的。
// 这里只出材料和记数。一处差异算哪一类、要不要升格成规则，由主控读完材料后判断；
// 升格之前还要在核心样本上数一遍（references/memory-system.md"首稿和定稿成对学习"）。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { comparePair, formatPairDiff, formatLedger, candidateStatus, EDITORS, DIRECTIONS, TYPES, PROMOTE_MIN_PAIRS } from "../lib/pair-diff.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");
// 成对数据默认在 corpus/pairs。测试用 CA_PAIRS_DIR 指到临时目录，完全不碰真实数据。
const pairsDir = process.env.CA_PAIRS_DIR ? path.resolve(process.env.CA_PAIRS_DIR) : path.join(rootDir, "corpus", "pairs");

function usage() {
  return `用法:
  node content-agentic/bin/pair.mjs save [任务目录 | run_id] --draft <AI 稿文件> --final <定稿文件> [选项]  存一对，并对比
      历史对子不接任务目录，用 --run-id 标明来源
  node content-agentic/bin/pair.mjs list                                                                  列出已存的成对
  node content-agentic/bin/pair.mjs show <成对编号>                                                         看一对的对比材料
  node content-agentic/bin/pair.mjs note <成对编号> --type <类型> --what <说明> [选项]                     记一条候选差异
  node content-agentic/bin/pair.mjs ledger                                                                看台账

save 选项:
  --editor 老潘|客户|混合|不明       这一版主要是谁在改（必填）
  --direction AI稿被改|AI改动被退回  改动方向（必填）
  --run-id 来源标签                  历史对子的来源（如 run 目录名或项目名）
  --note 说明                       一句话背景

note 选项:
  --type 文风|事实口径|客户要求      差异类型（必填）
  --what 说明                       这条差异是什么（必填）
  --editor 老潘|客户|混合|不明       这条差异是谁改的（默认沿成对的 editor）
  --pair 成对编号                   证据来自哪一对（默认本对）

说明:
  一对只存"AI 稿 + 定稿"两份原文和对比结果。中间稿不进库。
  定稿必须来自老潘确认的终稿（本机 runs/ 里的任务用 workbench.mjs finalize 确认过的；
  历史对子直接指定 --final 文件）。升格规则前先在 20 篇核心样本上数一遍。`;
}

function parseArgs(argv) {
  const args = {
    command: "",
    target: "",
    draft: "",
    final: "",
    editor: "",
    direction: "",
    type: "",
    what: "",
    pair: "",
    note: "",
    runId: "",
    json: false,
    help: false,
  };
  const rest = [...argv];
  const value = (flag) => {
    const next = rest.shift();
    if (!next || next.startsWith("--")) throw new Error(`${flag} 需要一个值`);
    return next;
  };
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--draft") args.draft = value(item);
    else if (item === "--final") args.final = value(item);
    else if (item === "--editor") args.editor = value(item);
    else if (item === "--direction") args.direction = value(item);
    else if (item === "--type") args.type = value(item);
    else if (item === "--what") args.what = value(item);
    else if (item === "--pair") args.pair = value(item);
    else if (item === "--note") args.note = value(item);
    else if (item === "--run-id") args.runId = value(item);
    else if (!args.command) args.command = item;
    else if (!args.target) args.target = item;
    else throw new Error(`未知参数：${item}`);
  }
  return args;
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").replace(/\r/g, "");
  } catch {
    return "";
  }
}

function sha(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// 任务目录里的终稿：workbench.md 的【终稿】区块；定稿存档优先用 finalize 时留下的 final.md。
function readFinalFromRun(runDir) {
  const status = readJson(path.join(runDir, "status.json"));
  const finalPath = status?.final_file ? path.join(runDir, status.final_file) : path.join(runDir, "final.md");
  if (fs.existsSync(finalPath)) return readText(finalPath);
  const workbench = readText(path.join(runDir, status?.workbench || "workbench.md"));
  const match = workbench.match(/【终稿】[ \t]*\n([\s\S]*?)(?=\n## (?:画面设计|审核))/);
  return match ? match[1].trim() : "";
}

function pairDir(seq) {
  return path.join(pairsDir, String(seq).padStart(3, "0"));
}

function nextSeq() {
  if (!fs.existsSync(pairsDir)) return 1;
  const seqs = fs.readdirSync(pairsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => Number(entry.name))
    .filter((n) => Number.isInteger(n));
  return (seqs.length ? Math.max(...seqs) : 0) + 1;
}

function cmdSave(args) {
  if (!args.draft) throw new Error("要给出 --draft <AI 稿文件>。");
  if (!args.final) throw new Error("要给出 --final <定稿文件>。");
  if (!args.editor) throw new Error(`要给出 --editor：${EDITORS.join("、")}`);
  if (!args.direction) throw new Error(`要给出 --direction：${DIRECTIONS.join("、")}`);
  if (!EDITORS.includes(args.editor)) throw new Error(`--editor 只能是：${EDITORS.join("、")}`);
  if (!DIRECTIONS.includes(args.direction)) throw new Error(`--direction 只能是：${DIRECTIONS.join("、")}`);

  // 有任务目录：定稿必须 finalize 确认过。历史对子不接任务目录，直接给 --draft/--final（--run-id 标来源）。
  let runDir = "";
  let status = null;
  if (args.target) {
    const byCwd = path.resolve(process.cwd(), args.target);
    const byRuns = path.join(runsDir, path.basename(args.target));
    runDir = fs.existsSync(byCwd) ? byCwd : fs.existsSync(byRuns) ? byRuns : "";
    if (!runDir) throw new Error(`找不到任务：${args.target}`);
    status = readJson(path.join(runDir, "status.json"));
    if (!status?.final_accepted) throw new Error(`这个任务还没确认终稿（先跑 workbench.mjs finalize --write）。`);
  }

  const draftPath = path.resolve(process.cwd(), args.draft);
  const finalPath = path.resolve(process.cwd(), args.final);
  if (!fs.existsSync(draftPath)) throw new Error(`找不到 AI 稿：${args.draft}`);
  if (!fs.existsSync(finalPath)) throw new Error(`找不到定稿：${args.final}`);
  const draftText = readText(draftPath);
  const finalText = readText(finalPath);
  if (status && (!status.final_sha256 || crypto.createHash("sha256").update(finalText.trim()).digest("hex") !== status.final_sha256)) {
    throw new Error("成对学习的定稿与已确认版本不同；请使用已确认的 final.md。");
  }
  if (draftText.length < 80) throw new Error("AI 稿太短，不能入库。");
  if (finalText.length < 80) throw new Error("定稿太短，不能入库。");

  const seq = nextSeq();
  const dir = pairDir(seq);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "draft.md"), `${draftText}\n`);
  fs.writeFileSync(path.join(dir, "final.md"), `${finalText}\n`);

  const diff = comparePair(draftText, finalText);
  const meta = {
    id: `pair-${String(seq).padStart(3, "0")}`,
    run_id: args.runId || status?.run_id || (runDir ? path.basename(runDir) : "历史补录"),
    created_at: new Date().toISOString(),
    editor: args.editor,
    direction: args.direction,
    note: args.note,
    draft_label: path.basename(args.draft),
    final_label: path.basename(args.final),
    draft_hash: sha(draftText),
    final_hash: sha(finalText),
  };
  writeJson(path.join(dir, "meta.json"), meta);
  fs.writeFileSync(path.join(dir, "diff.md"), `${formatPairDiff(meta, diff)}\n`);
  return { seq, dir, meta, diff };
}

function cmdList(args) {
  if (!fs.existsSync(pairsDir)) return { pairs: [] };
  const seqs = fs.readdirSync(pairsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => Number(entry.name))
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => a - b);
  const pairs = seqs.map((seq) => {
    const meta = readJson(path.join(pairDir(seq), "meta.json"));
    return { seq, ...meta };
  });
  return { pairs };
}

function cmdShow(args) {
  if (!args.target) throw new Error("要给出成对编号。");
  const seq = Number(args.target);
  if (!Number.isInteger(seq)) throw new Error("成对编号是数字。");
  const diffPath = path.join(pairDir(seq), "diff.md");
  if (!fs.existsSync(diffPath)) throw new Error(`找不到 ${pairDir(seq)}/diff.md，先跑 save。`);
  return { seq, diff: readText(diffPath) };
}

function loadLedger() {
  return readJson(path.join(pairsDir, "ledger.json"), { candidates: [] });
}

function saveLedger(ledger) {
  writeJson(path.join(pairsDir, "ledger.json"), ledger);
  fs.writeFileSync(path.join(pairsDir, "ledger.md"), `${formatLedger(ledger)}\n`);
}

function cmdNote(args) {
  if (!args.target) throw new Error("要给出成对编号。");
  if (!args.type) throw new Error(`要给出 --type：${TYPES.join("、")}`);
  if (!args.what) throw new Error("要给出 --what <说明>。");
  if (!TYPES.includes(args.type)) throw new Error(`--type 只能是：${TYPES.join("、")}`);
  const seq = Number(args.target);
  if (!Number.isInteger(seq)) throw new Error("成对编号是数字。");
  const meta = readJson(path.join(pairDir(seq), "meta.json"));
  if (!meta) throw new Error(`找不到成对 ${seq} 的 meta.json。`);
  const editor = args.editor || meta.editor;
  if (!EDITORS.includes(editor)) throw new Error(`--editor 只能是：${EDITORS.join("、")}`);
  const pairId = args.pair || meta.id;

  const ledger = loadLedger();
  let candidate = ledger.candidates.find((item) => item.label === args.what && item.type === args.type);
  if (!candidate) {
    candidate = {
      id: `cand-${String(ledger.candidates.length + 1).padStart(3, "0")}`,
      label: args.what,
      type: args.type,
      created_at: new Date().toISOString(),
      evidence: [],
      promoted_at: "",
      promoted_to: "",
      core_check: "",
      retired_at: "",
      retired_reason: "",
    };
    ledger.candidates.push(candidate);
  }
  candidate.evidence.push({
    pair: pairId,
    editor,
    date: new Date().toISOString().slice(0, 10),
    what: args.what,
    draft_quote: "",
    final_quote: "",
  });
  saveLedger(ledger);
  return { candidate, counted: candidate.evidence.filter((item) => item.editor === "老潘").map((item) => item.pair) };
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    process.exit(0);
  }
  if (args.command === "save") {
    const result = cmdSave(args);
    if (args.json) console.log(JSON.stringify({ seq: result.seq, ...result.meta, identical: result.diff.identical, draft_units: result.diff.draft.units, final_units: result.diff.final.units, same: result.diff.draft.same, near: result.diff.draft.near, gone: result.diff.draft.gone, fresh: result.diff.final.fresh, fresh_char_pct: result.diff.final.fresh_char_pct }, null, 2));
    else {
      console.log(`已存成对 ${result.seq}：${result.dir}`);
      console.log(`  AI 稿 ${result.diff.draft.units} 句：原样留下 ${result.diff.draft.same}，改写 ${result.diff.draft.near}，定稿里没有 ${result.diff.draft.gone}`);
      console.log(`  定稿 ${result.diff.final.units} 句：和 AI 稿一样 ${result.diff.final.same}，改写 ${result.diff.final.near}，AI 稿里没有 ${result.diff.final.fresh}（占定稿口播 ${result.diff.final.fresh_char_pct}%）`);
      console.log(`  结构行：AI 稿 ${result.diff.draft.scaffold.length} 行，定稿 ${result.diff.final.scaffold.length} 行`);
      console.log(`  对比材料：${path.join(result.dir, "diff.md")}`);
    }
  } else if (args.command === "list") {
    const result = cmdList(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const pair of result.pairs) {
        console.log(`${String(pair.seq).padStart(3, "0")}｜${pair.editor}｜${pair.direction}｜${pair.draft_label} → ${pair.final_label}${pair.note ? `｜${pair.note}` : ""}`);
      }
      if (!result.pairs.length) console.log("还没有成对。先跑 save。");
    }
  } else if (args.command === "show") {
    const result = cmdShow(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.diff);
  } else if (args.command === "note") {
    const result = cmdNote(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`已记候选：${result.candidate.label}（${result.candidate.type}）`);
      console.log(`  证据 ${result.candidate.evidence.length} 条，其中老潘改的 ${result.counted.length} 对：${result.counted.join("、") || "无"}`);
      console.log(`  状态：${candidateStatus(result.candidate)}（够 ${PROMOTE_MIN_PAIRS} 对才提示可升格；升格前在 20 篇核心样本上数一遍）`);
    }
  } else if (args.command === "ledger") {
    const ledger = loadLedger();
    if (args.json) console.log(JSON.stringify(ledger, null, 2));
    else console.log(formatLedger(ledger));
  } else {
    throw new Error(`未知命令：${args.command}`);
  }
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
