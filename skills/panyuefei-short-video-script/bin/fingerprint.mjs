#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { extractFinalScript } from "../lib/script-integrity.mjs";
import {
  BASELINE_PATH,
  MARKERS,
  buildBaseline,
  compareWithCore,
  loadBaseline,
  loadCoreIndex,
  measureFingerprint,
  readCoreSample,
} from "../lib/style-fingerprint.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/fingerprint.mjs <脚本文件 | 任务目录 | run_id>   量一篇稿子，和核心样本对照
  node content-agentic/bin/fingerprint.mjs --list                        列出核心样本（选对标稿用）
  node content-agentic/bin/fingerprint.mjs --rebuild                     核心样本有增删后，重算基线

常用选项:
  --json        输出 JSON

说明:
  核心样本是老潘亲自圈定的定稿（corpus/core/）。这里只量节奏、人称、原声、急停这些能数的东西，
  结果只作提示，不计分；像不像潘越飞，最后要拿稿子和 2 篇同形态核心样本并排读。`;
}

function parseArgs(argv) {
  const args = { target: "", list: false, rebuild: false, json: false, help: false };
  for (const item of argv) {
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--list") args.list = true;
    else if (item === "--rebuild") args.rebuild = true;
    else if (!args.target) args.target = item;
    else throw new Error(`未知参数：${item}`);
  }
  return args;
}

function measureCore() {
  const index = loadCoreIndex();
  return index.items.map((item) => ({
    seq: item.seq,
    subject: item.subject,
    form: item.form,
    commercial: item.commercial,
    stats: item.stats !== false,
    fingerprint: measureFingerprint(readCoreSample(item.seq)),
  }));
}

function rebuild() {
  const items = measureCore();
  const baseline = {
    generated_at: new Date().toISOString(),
    source: "corpus/core/*.txt（老潘圈定的核心样本）",
    ...buildBaseline(items),
    items: items.map(({ seq, subject, form, commercial, stats, fingerprint }) => ({ seq, subject, form, commercial, stats, ...fingerprint })),
  };
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

function readTarget(input) {
  const candidates = [path.resolve(process.cwd(), input), path.join(runsDir, input)];
  const found = candidates.find((item) => fs.existsSync(item));
  if (!found) throw new Error(`找不到：${input}`);
  if (fs.statSync(found).isDirectory()) {
    const workbench = fs.readFileSync(path.join(found, "workbench.md"), "utf8");
    const script = extractFinalScript(workbench);
    if (!script) throw new Error("工作台里还没有【终稿】。");
    return script;
  }
  const text = fs.readFileSync(found, "utf8");
  return text.includes("【终稿】") ? extractFinalScript(text) : text;
}

function printRanges(baseline) {
  const rows = {
    spoken_chars: "口播字数",
    visual_note_count: "画面备注条数",
    clause_median: "气口中位字数",
    clause_within_15_pct: "15 字内气口占比(%)",
    sentence_median: "整句中位字数",
    wo_per_1000: "每千字“我”",
    ni_per_1000: "每千字“你”",
    dajia: "“大家”",
    questions: "问号",
    exclaims: "感叹号",
    quoted: "引号原声",
    last_sentence_chars: "末句字数",
  };
  console.log(`核心样本 ${baseline.sample_count} 篇（不含：${baseline.excluded.join("、") || "无"}）`);
  for (const [key, label] of Object.entries(rows)) {
    const range = baseline.ranges[key];
    console.log(`  ${label}：中位 ${range.median}，范围 ${range.min}–${range.max}`);
  }
  console.log(`  前两句有“我”：${baseline.wo_in_first_two}/${baseline.sample_count} 篇`);
  for (const marker of MARKERS) {
    const base = baseline.markers[marker.id];
    console.log(`  ${marker.label}：${base.hit}/${base.of} 篇`);
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.target && !args.list && !args.rebuild)) {
    console.log(usage());
    process.exit(0);
  }

  if (args.rebuild) {
    const baseline = rebuild();
    if (args.json) console.log(JSON.stringify(baseline, null, 2));
    else {
      console.log(`已重算基线：${path.relative(rootDir, BASELINE_PATH)}`);
      printRanges(baseline);
    }
  } else if (args.list) {
    const baseline = loadBaseline() || rebuild();
    if (args.json) console.log(JSON.stringify(baseline.items, null, 2));
    else {
      for (const item of baseline.items) {
        console.log(
          `${String(item.seq).padStart(3, "0")}｜${item.form}｜${item.commercial ? "商单" : "自选"}｜口播 ${item.spoken_chars}｜画面 ${item.visual_note_count}｜${item.subject}${item.stats ? "" : "（演讲稿，只参考口吻）"}`,
        );
      }
    }
  } else {
    const fingerprint = measureFingerprint(readTarget(args.target));
    const result = compareWithCore(fingerprint);
    if (args.json) console.log(JSON.stringify({ fingerprint, ...result }, null, 2));
    else {
      console.log(`口播 ${fingerprint.spoken_chars} 字｜画面备注 ${fingerprint.visual_note_count} 条`);
      console.log(result.summary);
      for (const item of result.missing) console.log(`  · ${item.label}：${item.hint}`);
    }
  }
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
