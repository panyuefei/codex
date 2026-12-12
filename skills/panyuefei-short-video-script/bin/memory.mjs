#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { extractFinalScript } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");
const memoryDir = path.join(rootDir, "memory");

function usage() {
  return `用法:
  node content-agentic/bin/memory.mjs sync [任务目录或 run_id] [选项]

常用选项:
  --write    写入 memory；不加时只预览
  --json     输出 JSON 摘要

说明:
  从单 Agentic 工作台提取“本轮沉淀”、主轴、主创/编导蓝图、成片反馈、审核和运营包装，写入风格记忆、创意账本、视觉记忆、平台记忆和案例库。`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command: command || "", run: "", write: false, json: false, help: false };

  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--write") args.write = true;
    else if (item === "--json") args.json = true;
    else if (!args.run) args.run = item;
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

function bulletize(section) {
  return section
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith("- ") ? line : `- ${line}`));
}

function removeFeedbackPlaceholders(section) {
  return section
    .split("\n")
    .filter((line) => !/^- (是否已回流|来源|热评\/高赞反馈|下一轮动作)：\s*$/.test(line.trim()))
    .join("\n")
    .trim();
}

function removeVisualFeedbackPlaceholders(section) {
  return section
    .split("\n")
    .filter(
      (line) =>
        !/^- (是否已复盘|成片文件|对应终稿|主创路线是否成立|导演模型是否成立|标志性场面|贯穿母题|声音反馈|视觉兑现|平台数据|应保留|应优化|剪辑反馈|稳定规则候选|项目特例)：\s*$/.test(
          line.trim(),
        ) && !/^- 规则置信度：脚本推演\/单条成片验证\/跨成片稳定\s*$/.test(line.trim()),
    )
    .join("\n")
    .trim();
}

function appendUnique(filePath, block, marker) {
  const current = readText(filePath);
  if (marker && current.includes(marker)) return false;
  fs.appendFileSync(filePath, `${current.endsWith("\n") ? "" : "\n"}${block.trim()}\n`);
  return true;
}

function removeExistingBlock(filePath, marker) {
  const current = readText(filePath);
  if (!marker || !current.includes(marker)) return false;
  const markerIndex = current.indexOf(marker);
  if (current.indexOf(marker, markerIndex + marker.length) >= 0) throw new Error(`重复记忆标记，未修改：${filePath}`);
  const start = [...current.slice(0, markerIndex).matchAll(/^## [^\n]*$/gm)].at(-1)?.index;
  if (start === undefined || current.slice(start, markerIndex).includes("<!-- memory-source:")) {
    throw new Error(`记忆块边界不明确，未修改：${filePath}`);
  }
  if (current.slice(start, markerIndex).includes("<!-- memory-curated: true -->")) {
    throw new Error(`人工整理的记忆需定向合并，未修改：${filePath}`);
  }
  let end = markerIndex + marker.length;
  if (current.slice(end, end + 2) === "\r\n") end += 2;
  else if (current[end] === "\n") end += 1;
  fs.writeFileSync(filePath, current.slice(0, start) + current.slice(end));
  return true;
}

function isHardwareSubscriptionLike(text) {
  const hardware = /AI\s*眼镜|AI眼镜|智能眼镜|Ray-Ban\s*Meta|Conversation\s*Focus|Meta\s*One/i.test(text);
  const subscription = /订阅|月费|付费|额度|时长|3\s*小时|15\s*小时|续费|Premium|能力|所有权|买下设备/i.test(text);
  return hardware && subscription;
}

function scopeForTopic(topic, axis, workbench, type = "") {
  const text = `${topic}\n${axis}\n${workbench}`;
  if (type === "shorttext") {
    return "短图文、判断清单、现场商业观察、个人转型与行业评论。";
  }
  if (isHardwareSubscriptionLike(text)) return "AI 硬件、智能眼镜、消费科技订阅化、科技产业批评。";
  if (/AI\s*浏览器|AI浏览器|浏览器|网页|搜索框|入口|搜索|答案框|素材层/.test(text)) {
    return "AI 浏览器、搜索入口、内容产业、科技商业。";
  }
  if (/自动驾驶|无人驾驶|Robotaxi|Cybercab|NHTSA|L4/.test(text)) {
    return "自动驾驶、智能汽车、监管责任、科技产业批评。";
  }
  if (/IPO|上市|股票|估值|指数|接盘|买未来|承担未来价格|发行价|公开市场|散户/i.test(text)) {
    return "财经科技热点、IPO、投融资、商业叙事。";
  }
  if (/AI硬件|AI 硬件|机器人|人形|智能汽车|AI影视|消费科技|产品发布|发布会|产业批评|科技产业批评/.test(text)) {
    return "AI 硬件、消费科技新品、产品发布会后评论、科技产业批评。";
  }
  return "科技商业、客户商单、产品发布、短视频脚本。";
}

function buildMemory(runDir) {
  const status = readJson(path.join(runDir, "status.json"));
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const runId = status.run_id || path.basename(runDir);
  const topic = status.topic || "未记录";
  const date = new Date().toISOString().slice(0, 10);
  const marker = `<!-- memory-source: ${runId} -->`;

  const axis = extractBlock(workbench, "主轴");
  const sediment = extractSection(workbench, "本轮沉淀");
  const review = extractSection(workbench, "审核");
  const operations = extractSection(workbench, "运营包装");
  const visual = extractSection(workbench, "画面设计");
  const visualFeedback = removeVisualFeedbackPlaceholders(extractSection(workbench, "成片反馈回流"));
  const radar = extractSection(workbench, "情报雷达");
  const feedback = removeFeedbackPlaceholders(extractSection(workbench, "发布反馈回流"));
  const iterationLog = extractSection(workbench, "迭代日志");
  const finalConfirm = extractSection(workbench, "终稿确认");

  const styleRule = extractBullet(sediment, "风格记忆");
  const visualRule = extractBullet(sediment, "视觉记忆");
  const platformRule = extractBullet(sediment, "平台记忆");
  const caseRule = extractBullet(sediment, "案例沉淀");
  const reviewScore = extractBullet(review, "分数") || status.review_score || "未记录";
  const reviewRoute = extractBullet(review, "能否交付") || status.review_route || "未记录";
  const risk = extractBullet(review, "最大风险");
  const axisLines = bulletize(axis);
  const operationLines = bulletize(operations);
  const radarLines = bulletize(radar);
  const feedbackLines = bulletize(feedback).slice(0, 18);
  const iterationLines = bulletize(iterationLog).slice(0, 24);
  const finalLines = bulletize(finalConfirm).slice(0, 8);
  const visualFeedbackLines = bulletize(visualFeedback).slice(0, 24);
  const creativeRoute = extractBullet(visual, "主路线") || status.creative_route_label || status.creative_route || "未记录";
  const signatureScene = extractBullet(visual, "标志性场面") || status.signature_scene || "未记录";
  const recurringMotif = extractBullet(visual, "贯穿母题") || status.recurring_motif || "未记录";
  const lastImage = extractBullet(visual, "最后一个画面") || "未记录";
  const evidenceEngine = extractBullet(visual, "核心证据发动机") || "未记录";
  const soundMotif = extractBullet(visual, "声音母题") || "未记录";
  const editingArgument = extractBullet(visual, "剪辑论证") || "未记录";
  const visualPayoff = extractBullet(visual, "视觉兑现") || "未记录";
  const creativeDedup = extractBullet(visual, "近作去重") || "未记录";
  const directorModel = extractBullet(visual, "导演模型") || status.director_model_label || status.director_model || "未记录";
  const visualProposition = extractBullet(visual, "可视命题") || "未记录";
  const emotionArc = extractBullet(visual, "情绪曲线") || "未记录";
  const evidenceChain = extractBullet(visual, "三层证据链") || "未记录";
  const editRhythm = extractBullet(visual, "剪辑节拍") || "未记录";
  const layoutStrategy = extractBullet(visual, "版式策略") || "未记录";
  const scope = scopeForTopic(topic, axis, workbench, status.type);

  const styleBlock = [
    `## ${date}｜${topic}`,
    ``,
    `- 触发：${runId} 单 Agentic 工作台通过审核。`,
    `- 规则：${styleRule || "本次没有明确风格沉淀。"}`,
    `- 主轴：`,
    ...(axisLines.length ? axisLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 多轮反馈：`,
    ...(iterationLines.length ? iterationLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 终稿确认：`,
    ...(finalLines.length ? finalLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 适用范围：${scope}`,
    marker,
    ``,
  ].join("\n");

  const platformBlock = [
    `## ${date}｜${topic}`,
    ``,
    `- 触发：${runId} 运营包装已生成。`,
    `- 规则：${platformRule || "本次没有明确平台沉淀。"}`,
    `- 平台包装：`,
    ...(operationLines.length ? operationLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 发布后反馈：`,
    ...(feedbackLines.length ? feedbackLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 终稿确认：`,
    ...(finalLines.length ? finalLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 适用范围：视频号、小红书、公众号、B站、抖音。`,
    marker,
    ``,
  ].join("\n");

  const visualBlock = [
    `## ${date}｜${topic}`,
    ``,
    `- 来源：${runId}`,
    `- 导演模型：${directorModel}`,
    `- 可视命题：${visualProposition}`,
    `- 情绪曲线：${emotionArc}`,
    `- 三层证据链：${evidenceChain}`,
    `- 剪辑节拍：${editRhythm}`,
    `- 版式策略：${layoutStrategy}`,
    `- 本轮视觉规则：${visualRule || "本次没有额外视觉沉淀。"}`,
    `- 成片反馈：`,
    ...(visualFeedbackLines.length ? visualFeedbackLines.map((line) => `  ${line}`) : [`  - 未提供成片反馈，当前仅为脚本/编导推演。`]),
    `- 终稿确认：`,
    ...(finalLines.length ? finalLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    marker,
    ``,
  ].join("\n");

  const creativeBlock = [
    `## ${date}｜${topic}`,
    ``,
    `- 来源：${runId}`,
    `- 主创路线：${creativeRoute}`,
    `- 标志性场面：${signatureScene}`,
    `- 贯穿母题：${recurringMotif}`,
    `- 最后一个画面：${lastImage}`,
    `- 核心证据发动机：${evidenceEngine}`,
    `- 声音母题：${soundMotif}`,
    `- 剪辑论证：${editingArgument}`,
    `- 视觉兑现：${visualPayoff}`,
    `- 近作去重：${creativeDedup}`,
    `- 成片反馈：`,
    ...(visualFeedbackLines.length ? visualFeedbackLines.map((line) => `  ${line}`) : [`  - 未提供成片反馈，当前仅为主创/编导推演。`]),
    `- 终稿确认：`,
    ...(finalLines.length ? finalLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    marker,
    ``,
  ].join("\n");

  const caseBlock = [
    `## ${date}｜${topic}`,
    ``,
    `- 来源：${runId}`,
    `- 状态：${status.current_stage || "未记录"}；审核：${reviewScore}｜${reviewRoute}`,
    `- 可复用主轴：`,
    ...(axisLines.length ? axisLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 情报边界：`,
    ...(radarLines.length ? radarLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 发布后反馈：`,
    ...(feedbackLines.length ? feedbackLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 多轮改稿：`,
    ...(iterationLines.length ? iterationLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 终稿确认：`,
    ...(finalLines.length ? finalLines.map((line) => `  ${line}`) : [`  - 未记录`]),
    `- 复盘结论：${caseRule || "本次没有明确案例沉淀。"}`,
    `- 最大风险：${risk || "未记录"}`,
    marker,
    ``,
  ].join("\n");

  return {
    run_id: runId,
    topic,
    run_dir: runDir,
    workbench: workbenchPath,
    blocks: {
      style: styleBlock,
      creative: creativeBlock,
      visual: visualBlock,
      platform: platformBlock,
      case: caseBlock,
    },
    targets: {
      style: path.join(memoryDir, "style-memory.md"),
      creative: path.join(memoryDir, "creative-ledger.md"),
      visual: path.join(memoryDir, "visual-memory.md"),
      platform: path.join(memoryDir, "platform-memory.md"),
      case: path.join(memoryDir, "case-library.md"),
    },
    marker,
  };
}

function sync(args) {
  const runDir = resolveRun(args.run);
  const accepted = readJson(path.join(runDir, "status.json"));
  const script = extractFinalScript(readText(path.join(runDir, accepted.workbench || "workbench.md"))).trim();
  if (!accepted.final_accepted || !accepted.final_source || !accepted.final_sha256) {
    throw new Error("记忆同步需要明确终稿确认、确认来源及版本哈希；审核通过或几天未修改不算确认。");
  }
  if (!script || createHash("sha256").update(script).digest("hex") !== accepted.final_sha256) {
    throw new Error("正文已变化，不能沿用旧终稿确认写入记忆。");
  }
  const memory = buildMemory(runDir);
  const wrote = {};

  if (args.write) {
    fs.mkdirSync(memoryDir, { recursive: true });
    removeExistingBlock(memory.targets.style, memory.marker);
    removeExistingBlock(memory.targets.creative, memory.marker);
    removeExistingBlock(memory.targets.visual, memory.marker);
    removeExistingBlock(memory.targets.platform, memory.marker);
    removeExistingBlock(memory.targets.case, memory.marker);
    wrote.style = appendUnique(memory.targets.style, memory.blocks.style, memory.marker);
    wrote.creative = appendUnique(memory.targets.creative, memory.blocks.creative, memory.marker);
    wrote.visual = appendUnique(memory.targets.visual, memory.blocks.visual, memory.marker);
    wrote.platform = appendUnique(memory.targets.platform, memory.blocks.platform, memory.marker);
    wrote.case = appendUnique(memory.targets.case, memory.blocks.case, memory.marker);

    const statusPath = path.join(runDir, "status.json");
    const status = readJson(statusPath);
    const workbenchText = readText(memory.workbench);
    if (/## 终稿确认[\s\S]*?记忆同步状态：待同步/.test(workbenchText)) {
      fs.writeFileSync(memory.workbench, workbenchText.replace(/- 记忆同步状态：待同步/, "- 记忆同步状态：已同步"));
    }
    writeJson(statusPath, {
      ...status,
      memory_synced: true,
      creative_memory_synced: true,
      visual_memory_synced: true,
      memory_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }

  return {
    run_id: memory.run_id,
    topic: memory.topic,
    wrote: args.write,
    written: wrote,
    targets: memory.targets,
    preview: args.write ? undefined : memory.blocks,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已同步" : "预览"}记忆：${result.run_id}`);
  console.log(`选题：${result.topic}`);
  console.log(`风格记忆：${result.targets.style}`);
  console.log(`创意账本：${result.targets.creative}`);
  console.log(`视觉记忆：${result.targets.visual}`);
  console.log(`平台记忆：${result.targets.platform}`);
  console.log(`案例库：${result.targets.case}`);
  if (result.preview) {
    console.log("");
    console.log(result.preview.case.trim());
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    process.exit(0);
  }
  if (args.command !== "sync") throw new Error(`未知命令：${args.command}`);

  const result = sync(args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
