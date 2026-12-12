#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { extractFinalScript } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/compare.mjs <旧 run_id> <新 run_id> [选项]

常用选项:
  --write       写入新 run 的 compare-report.md
  --out <file>  指定输出文件
  --json        输出 JSON 摘要

说明:
  对比两次单 Agentic 工作台，抽取主轴、情报边界、终稿、审核和运营包装，判断新版本是否有明确信息增量。`;
}

function parseArgs(argv) {
  const args = { oldRun: "", newRun: "", write: false, out: "", json: false, help: false };
  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--write") args.write = true;
    else if (item === "--json") args.json = true;
    else if (item === "--out") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--out 需要一个文件路径");
      args.out = value;
    } else if (!args.oldRun) args.oldRun = item;
    else if (!args.newRun) args.newRun = item;
    else throw new Error(`未知参数：${item}`);
  }
  return args;
}

function listRunDirs() {
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(runsDir, entry.name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || b.localeCompare(a));
}

function resolveRun(input) {
  if (!input) throw new Error("需要提供两个 run_id。");

  const direct = path.resolve(process.cwd(), input);
  if (fs.existsSync(direct)) return direct;

  const byId = path.join(runsDir, input);
  if (fs.existsSync(byId)) return byId;

  const matches = listRunDirs().filter((dir) => path.basename(dir).includes(input));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`匹配到多个任务，请提供更完整的 run_id：\n${matches.map((dir) => `- ${path.basename(dir)}`).join("\n")}`);
  }

  throw new Error(`找不到任务：${input}`);
}

function readJson(filePath, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function extractSection(text, heading) {
  const match = text.match(new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`));
  return match?.[1]?.trim() || "";
}

function extractBlock(text, label) {
  const start = text.indexOf(`【${label}】`);
  if (start === -1) return "";
  const after = text.slice(start + label.length + 2);
  const next = after.search(/\n【[^】]+】|\n## /);
  return (next === -1 ? after : after.slice(0, next)).trim();
}

function extractBullet(section, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`^- ${escaped}：(.+)$`, "m"));
  return match?.[1]?.trim() || "";
}

function bulletValue(block, label) {
  return extractBullet(block, label) || "未记录";
}

function keywordSet(text) {
  const stop = new Set([
    "SpaceX",
    "IPO",
    "Agentic",
    "radar",
    "run",
    "工作台",
    "本次",
    "实战测试",
    "未新建完整",
    "关键来源写入本工作台",
    "显示",
    "这个",
    "一个",
    "不是",
    "就是",
    "可以",
    "普通人",
    "公开市场",
  ]);
  return new Set(
    text
      .replace(/[，。！？；：“”《》（）【】、,.!?;:"'()[\]<>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .map((item) => item.trim())
      .filter((item) => item.length >= 2 && !stop.has(item))
      .filter((item) => !/Agentic|radar|工作台|本次|来源|显示/.test(item))
      .slice(0, 400),
  );
}

function diffKeywords(oldText, newText) {
  const oldSet = keywordSet(oldText);
  const newSet = keywordSet(newText);
  return [...newSet].filter((item) => !oldSet.has(item)).slice(0, 20);
}

function readRun(runDir) {
  const status = readJson(path.join(runDir, "status.json"));
  const workbench = readText(path.join(runDir, status.workbench || "workbench.md"));
  const axis = extractBlock(workbench, "主轴");
  const radar = extractSection(workbench, "情报雷达");
  const final = extractFinalScript(workbench);
  const review = extractSection(workbench, "审核");
  const operations = extractSection(workbench, "运营包装");

  return {
    run_id: status.run_id || path.basename(runDir),
    topic: status.topic || path.basename(runDir),
    status: status.current_stage || "unknown",
    review_score: Number(extractBullet(review, "分数") || status.review_score || 0),
    review_route: extractBullet(review, "能否交付") || status.review_route || "",
    axis,
    radar,
    final,
    operations,
    risk: extractBullet(review, "最大风险"),
  };
}

function scoreComparison(oldRun, newRun) {
  let score = 0;
  const reasons = [];
  const scoreDelta = (newRun.review_score || 0) - (oldRun.review_score || 0);
  const newKeywords = diffKeywords(`${oldRun.axis}\n${oldRun.final}\n${oldRun.operations}`, `${newRun.axis}\n${newRun.final}\n${newRun.operations}`);

  if (scoreDelta > 0) {
    score += Math.min(scoreDelta, 5) * 8;
    reasons.push(`审核分提升 ${scoreDelta} 分`);
  }
  if (newKeywords.length >= 5) {
    score += 25;
    reasons.push(`新增关键词/矛盾：${newKeywords.slice(0, 8).join("、")}`);
  }
  if (newRun.axis !== oldRun.axis) {
    score += 20;
    reasons.push("主轴发生明确变化");
  }
  if (newRun.operations !== oldRun.operations) {
    score += 10;
    reasons.push("平台包装发生变化");
  }
  if (/SEC|EDGAR|最终|定价|原文/.test(newRun.risk)) {
    score += 5;
    reasons.push("保留了发布前复核边界");
  }

  return {
    score: Math.min(100, score),
    score_delta: scoreDelta,
    new_keywords: newKeywords,
    verdict: score >= 70 ? "明显提升" : score >= 40 ? "有提升" : "提升有限",
    reasons,
    editorial_summary: {
      axis: `从“${bulletValue(oldRun.axis, "一句话主轴")}”推进到“${bulletValue(newRun.axis, "一句话主轴")}”。`,
      intelligence: summarizeIntelligenceDelta(oldRun.radar, newRun.radar),
      expression: summarizeExpressionDelta(oldRun.operations, newRun.operations),
      risk: `旧版风险：${trimSentence(oldRun.risk || "未记录")}；新版风险：${trimSentence(newRun.risk || "未记录")}。`,
    },
  };
}

function summarizeIntelligenceDelta(oldRadar, newRadar) {
  const strongB = bulletValue(newRadar, "强 B 来源");
  const comments = bulletValue(newRadar, "评论/互动参考");
  const oldReference = bulletValue(oldRadar, "B/C 类参考");
  const clean = (text) =>
    text
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .replace(/[。；;]+$/g, "")
      .trim();

  if (strongB !== "未记录" || comments !== "未记录") {
    return [
      strongB !== "未记录" ? `新版补入强 B 线索：${clean(strongB)}` : "",
      comments !== "未记录" ? `评论/互动层新增：${clean(comments)}` : "",
    ]
      .filter(Boolean)
      .join("；");
  }

  if (oldReference !== bulletValue(newRadar, "B/C 类参考")) {
    return `新版参考材料发生变化：${clean(bulletValue(newRadar, "B/C 类参考"))}`;
  }

  return "新版没有检测到明显新增情报点，主要变化来自表达和结构。";
}

function summarizeExpressionDelta(oldOperations, newOperations) {
  const oldVideo = bulletValue(oldOperations, "视频号");
  const newVideo = bulletValue(newOperations, "视频号");
  const oldXhs = bulletValue(oldOperations, "小红书");
  const newXhs = bulletValue(newOperations, "小红书");
  return `视频号从“${oldVideo}”调整为“${newVideo}”；小红书从“${oldXhs}”调整为“${newXhs}”。`;
}

function trimSentence(text) {
  return text.replace(/[。；;]+$/g, "").trim();
}

function oneLine(text) {
  return text.replace(/\n+/g, " ").replace(/\|/g, "/").trim() || "未记录";
}

function renderMarkdown(oldRun, newRun, comparison) {
  return [
    `# 单 Agentic 工作台对比报告`,
    ``,
    `- 旧版本：${oldRun.run_id}｜${oldRun.topic}`,
    `- 新版本：${newRun.run_id}｜${newRun.topic}`,
    `- 结论：${comparison.verdict}`,
    `- 对比得分：${comparison.score}`,
    ``,
    `## 核心变化`,
    ``,
    `| 项目 | 旧版本 | 新版本 |`,
    `|---|---|---|`,
    `| 审核分 | ${oldRun.review_score || "未记录"} | ${newRun.review_score || "未记录"} |`,
    `| 主轴 | ${oneLine(oldRun.axis)} | ${oneLine(newRun.axis)} |`,
    `| 最大风险 | ${oneLine(oldRun.risk)} | ${oneLine(newRun.risk)} |`,
    ``,
    `## 新增信息`,
    ``,
    `- 主轴升级：${comparison.editorial_summary.axis}`,
    `- 情报增量：${comparison.editorial_summary.intelligence}`,
    `- 表达升级：${comparison.editorial_summary.expression}`,
    `- 风险变化：${comparison.editorial_summary.risk}`,
    ``,
    `## 判断依据`,
    ``,
    ...(comparison.reasons.length ? comparison.reasons.map((item) => `- ${item}`) : [`- 暂无。`]),
    ``,
    `## 新版运营包装`,
    ``,
    newRun.operations || "未记录",
    ``,
    `## 结论`,
    ``,
    comparison.verdict === "明显提升"
      ? `新版比旧版更适合继续精修发布，尤其适合围绕新增矛盾做标题和开场。`
      : `新版可以作为迭代参考，但建议继续补情报或重拆主轴。`,
    ``,
  ].join("\n");
}

function compare(args) {
  const oldRun = readRun(resolveRun(args.oldRun));
  const newDir = resolveRun(args.newRun);
  const newRun = readRun(newDir);
  const comparison = scoreComparison(oldRun, newRun);
  const markdown = renderMarkdown(oldRun, newRun, comparison);
  const outPath = args.out ? path.resolve(process.cwd(), args.out) : path.join(newDir, "compare-report.md");
  if (args.write) fs.writeFileSync(outPath, markdown);

  return {
    old_run: oldRun.run_id,
    new_run: newRun.run_id,
    verdict: comparison.verdict,
    score: comparison.score,
    score_delta: comparison.score_delta,
    new_keywords: comparison.new_keywords,
    editorial_summary: comparison.editorial_summary,
    out: args.write ? outPath : "",
    markdown: args.write ? undefined : markdown,
  };
}

function printHuman(result) {
  console.log(`对比：${result.old_run} -> ${result.new_run}`);
  console.log(`结论：${result.verdict}`);
  console.log(`得分：${result.score}`);
  if (result.out) console.log(`报告：${result.out}`);
  else console.log(result.markdown);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!args.oldRun || !args.newRun) throw new Error("需要提供旧 run_id 和新 run_id。");
  const result = compare(args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
