#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/visual-feedback.mjs [任务目录或 run_id] --video <成片> [选项]

常用选项:
  --script <终稿>          对应终稿文件
  --analysis <分析JSON>    analyze_finished_video.swift 的分析结果
  --route <主创路线>       行动实证/人物纪录/观念场面及是否成立
  --model <导演模型>       成片实际采用/验证的导演模型
  --signature <标志性场面> 成片真正被记住或应强化的场面
  --motif <贯穿母题>       母题是否在开场、中段、结尾变义
  --sound <声音反馈>       原声、声音母题、静音和 BGM 反馈
  --payoff <视觉兑现>      最后画面是否兑现开场
  --metrics <平台数据>     留存、完播、互动或转化证据
  --keep <应保留>          成片中被验证有效的设计
  --improve <应优化>       下一版要修正的问题
  --editing <剪辑反馈>     节拍、版式、声音、可读性或转场反馈
  --rule <稳定规则候选>    候选规则，尚不自动升级为全局规则
  --project-only <特例>    只属于本项目/客户的视觉要求
  --confidence <置信度>    脚本推演/单条成片验证/跨成片稳定/平台数据验证
  --force                  同一成片已经回流时允许覆盖
  --write                  写入工作台和状态；不加时只预览
  --json                   输出 JSON 摘要

说明:
  把发布或确认成片的导演、剪辑和美术反馈写回工作台。只有终稿确认后再次运行 memory.mjs sync，规则才进入视觉记忆。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    video: "",
    script: "",
    analysis: "",
    route: "",
    model: "",
    signature: "",
    motif: "",
    sound: "",
    payoff: "",
    metrics: "",
    keep: "",
    improve: "",
    editing: "",
    rule: "",
    projectOnly: "",
    confidence: "单条成片验证",
    force: false,
    write: false,
    json: false,
    help: false,
  };
  const valueFlags = new Map([
    ["--video", "video"],
    ["--script", "script"],
    ["--analysis", "analysis"],
    ["--route", "route"],
    ["--model", "model"],
    ["--signature", "signature"],
    ["--motif", "motif"],
    ["--sound", "sound"],
    ["--payoff", "payoff"],
    ["--metrics", "metrics"],
    ["--keep", "keep"],
    ["--improve", "improve"],
    ["--editing", "editing"],
    ["--rule", "rule"],
    ["--project-only", "projectOnly"],
    ["--confidence", "confidence"],
  ]);

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (item === "--force") args.force = true;
    else if (valueFlags.has(item)) {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
      args[valueFlags.get(item)] = value;
    } else if (!args.run) args.run = item;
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
  if (!input) {
    const latest = listRunDirs()[0];
    if (!latest) throw new Error("还没有单 Agentic 工作台。");
    return latest;
  }
  const direct = path.resolve(process.cwd(), input);
  if (fs.existsSync(direct)) return direct;
  const byId = path.join(runsDir, input);
  if (fs.existsSync(byId)) return byId;
  const matches = listRunDirs().filter((dir) => path.basename(dir).includes(input));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`匹配到多个任务，请提供更完整的 run_id。`);
  throw new Error(`找不到任务：${input}`);
}

function readJson(filePath, fallback = {}) {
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
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function extractSection(text, heading) {
  return text.match(new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`))?.[1]?.trim() || "";
}

function replaceOrInsertSection(workbench, heading, body, beforeHeading) {
  const section = `## ${heading}\n\n${body.trim()}\n`;
  const pattern = new RegExp(`## ${heading}\\s*[\\s\\S]*?(?=\\n## |$)`);
  if (pattern.test(workbench)) return workbench.replace(pattern, section.trimEnd());
  if (beforeHeading && workbench.includes(`\n## ${beforeHeading}`)) {
    return workbench.replace(`\n## ${beforeHeading}`, `\n${section}\n## ${beforeHeading}`);
  }
  return `${workbench.trimEnd()}\n\n${section}`;
}

function resolveOptionalFile(value, label) {
  if (!value) return "";
  const filePath = path.resolve(process.cwd(), value);
  if (!fs.existsSync(filePath)) throw new Error(`${label}不存在：${value}`);
  return filePath;
}

function cleanPlaceholderSection(section) {
  if (!section || !/^- 是否已复盘：\s*$/m.test(section)) return section;
  return "";
}

function updateOnePageStatus(markdown) {
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：成片反馈已回流，等待视觉记忆同步或下一轮优化")
    .replace(/- 下一步：.*/, "- 下一步：确认稳定规则与项目特例，重新运行 memory.mjs sync 更新视觉记忆。")
    .replace(/- 最大风险：.*/, "- 最大风险：不能把单一客户模板或单条成片特效误学成潘越飞全局视觉风格。");
}

function writeVisualFeedback(args) {
  if (!args.video) throw new Error("需要 --video <成片文件>。");
  if (!["脚本推演", "单条成片验证", "跨成片稳定", "平台数据验证"].includes(args.confidence)) {
    throw new Error("--confidence 只能是：脚本推演、单条成片验证、跨成片稳定、平台数据验证。");
  }
  if (![args.signature, args.motif, args.sound, args.payoff, args.metrics, args.keep, args.improve, args.editing, args.rule].some(Boolean)) {
    throw new Error("至少提供标志性场面、母题、声音、兑现、平台数据、保留项、优化项、剪辑反馈或规则候选其中一项。");
  }

  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const videoPath = resolveOptionalFile(args.video, "成片");
  const scriptPath = resolveOptionalFile(args.script, "终稿");
  const analysisPath = resolveOptionalFile(args.analysis, "分析文件");
  const marker = `<!-- finished-video-source: ${videoPath} -->`;
  const existing = cleanPlaceholderSection(extractSection(workbench, "成片反馈回流"));
  if (existing.includes(marker) && !args.force) throw new Error("该成片已经回流；如需覆盖，请加 --force。");

  const now = new Date().toISOString();
  const block = [
    `### ${now}｜${path.basename(videoPath)}`,
    ``,
    `- 是否已复盘：是`,
    `- 成片文件：${videoPath}`,
    `- 对应终稿：${scriptPath || "工作台终稿"}`,
    `- 自动分析：${analysisPath || "未提供"}`,
    `- 主创路线是否成立：${args.route || status.creative_route_label || status.creative_route || "待人工确认"}`,
    `- 导演模型是否成立：${args.model || status.director_model_label || status.director_model || "待人工确认"}`,
    `- 标志性场面：${args.signature || "未记录"}`,
    `- 贯穿母题：${args.motif || "未记录"}`,
    `- 声音反馈：${args.sound || "未记录"}`,
    `- 视觉兑现：${args.payoff || "未记录"}`,
    `- 平台数据：${args.metrics || "未提供"}`,
    `- 应保留：${args.keep || "未记录"}`,
    `- 应优化：${args.improve || "未记录"}`,
    `- 剪辑反馈：${args.editing || "未记录"}`,
    `- 稳定规则候选：${args.rule || "未记录"}`,
    `- 项目特例：${args.projectOnly || "未记录"}`,
    `- 规则置信度：${args.confidence}`,
    marker,
    ``,
  ].join("\n");

  let nextExisting = existing;
  if (args.force && existing.includes(marker)) {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    nextExisting = existing.replace(new RegExp(`### [^\\n]+\\n[\\s\\S]*?${escaped}\\s*`, "g"), "").trim();
  }
  const body = [nextExisting, block.trim()].filter(Boolean).join("\n\n");
  const updated = updateOnePageStatus(replaceOrInsertSection(workbench, "成片反馈回流", body, "发布反馈回流"));

  if (args.write) {
    fs.writeFileSync(workbenchPath, updated);
    writeJson(statusPath, {
      ...status,
      current_stage: "finished_video_reviewed",
      next_action: "确认稳定规则与项目特例，重新运行 memory.mjs sync 更新视觉记忆。",
      finished_video_reviewed: true,
      finished_video_feedback_count: Number(status.finished_video_feedback_count || 0) + (existing.includes(marker) ? 0 : 1),
      finished_video_file: videoPath,
      finished_video_analysis: analysisPath,
      visual_feedback_confidence: args.confidence,
      creative_feedback_recorded: Boolean(args.route || args.signature || args.motif || args.sound || args.payoff),
      memory_synced: false,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    video: videoPath,
    model: args.model || status.director_model_label || status.director_model || "待人工确认",
    route: args.route || status.creative_route_label || status.creative_route || "待人工确认",
    confidence: args.confidence,
    block,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}成片反馈：${result.run_id}`);
  console.log(`成片：${result.video}`);
  console.log(`主创路线：${result.route}`);
  console.log(`导演模型：${result.model}`);
  console.log(`规则置信度：${result.confidence}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.block.trim());
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = writeVisualFeedback(args);
  if (args.json) {
    const { block, ...summary } = result;
    console.log(JSON.stringify(summary, null, 2));
  } else printHuman(result);
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
