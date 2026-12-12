#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");
const memoryCli = path.join(rootDir, "bin", "memory.mjs");

function usage() {
  return `用法:
  node content-agentic/bin/close.mjs [任务目录或 run_id] [选项]

常用选项:
  --write          写入 delivery-summary.md 和 status.json；不加时只预览
  --sync-memory    同步风格记忆、平台记忆和案例库
  --json           输出 JSON 摘要

说明:
  在发布包生成后收口单 Agentic 任务，生成交付摘要，并可选择同步记忆。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    write: false,
    syncMemory: false,
    json: false,
    help: false,
  };

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (item === "--sync-memory") args.syncMemory = true;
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

function extractSection(text, heading, nextHeading) {
  const pattern = nextHeading
    ? new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## ${nextHeading})`)
    : new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`);
  return text.match(pattern)?.[1]?.trim() || "";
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

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function ensurePublishReady(runDir, status) {
  const manifestPath = path.join(runDir, status.publish_dir || "publish", "manifest.json");
  if (!status.publish_ready || !fs.existsSync(manifestPath)) {
    throw new Error("任务还没有生成发布包，请先运行 publish.mjs。");
  }
  return { manifestPath, manifest: readJson(manifestPath) };
}

function syncMemory(runDir) {
  const stdout = execFileSync("node", [memoryCli, "sync", runDir, "--write", "--json"], {
    cwd: path.resolve(rootDir, ".."),
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function buildSummary(runDir, status, workbench, manifest, memoryResult) {
  const review =
    extractSection(workbench, "审核", "迭代日志") ||
    extractSection(workbench, "审核", "终稿确认") ||
    extractSection(workbench, "审核", "运营包装");
  const axis = extractBlock(workbench, "主轴");
  const operations = extractSection(workbench, "运营包装", "本轮沉淀");
  const radar = extractSection(
    workbench,
    "情报雷达",
    workbench.includes("\n## 外部雷达")
      ? "外部雷达"
      : workbench.includes("\n## 方案大纲")
        ? "方案大纲"
        : "主笔",
  );
  const risk = extractBullet(review, "最大风险") || "发布前复核事实边界。";
  const score = extractBullet(review, "分数") || status.review_score || "未记录";
  const platforms = manifest.platforms || [];
  const files = manifest.files || [];

  return [
    `# ${status.topic || status.run_id}｜交付摘要`,
    ``,
    `- run_id：${status.run_id || path.basename(runDir)}`,
    `- 状态：completed`,
    `- 审核：${score}｜${extractBullet(review, "能否交付") || "未记录"}`,
    `- 最大风险：${risk}`,
    `- 发布平台：${platforms.join("、") || "未记录"}`,
    `- 发布文件：${files.join("、") || "未记录"}`,
    `- 记忆同步：${memoryResult ? "已同步" : "未同步"}`,
    ``,
    `## 主轴`,
    ``,
    axis || "未记录",
    ``,
    `## 运营包装`,
    ``,
    operations || "未记录",
    ``,
    `## 情报边界`,
    ``,
    radar.split("\n").slice(0, 12).join("\n") || "未记录",
    ``,
    `## 下一步`,
    ``,
    `- 人工发布前复核关键事实、平台敏感表达和最终时间点。`,
    `- 发布后把高赞评论和用户反馈回流情报雷达。`,
    ``,
  ].join("\n");
}

function closeRun(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const { manifestPath, manifest } = ensurePublishReady(runDir, status);
  let memoryResult = null;
  if (args.write && args.syncMemory) memoryResult = syncMemory(runDir);

  const summary = buildSummary(runDir, status, workbench, manifest, memoryResult);
  const summaryPath = path.join(runDir, "delivery-summary.md");
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(summaryPath, summary);
    writeJson(statusPath, {
      ...status,
      current_stage: "completed",
      next_action: "本轮单 Agentic 内容任务已闭环；发布后可回流评论和复盘。",
      completed: true,
      completed_at: now,
      delivery_summary: "delivery-summary.md",
      memory_synced: Boolean(status.memory_synced || memoryResult),
      memory_synced_at: memoryResult ? now : status.memory_synced_at,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    wrote: args.write,
    synced_memory: Boolean(memoryResult),
    manifest: manifestPath,
    summary: summaryPath,
    platforms: manifest.platforms || [],
    files: manifest.files || [],
    preview: args.write ? undefined : summary,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已收口" : "预览收口"}：${result.run_id}`);
  console.log(`平台：${result.platforms.join("、")}`);
  console.log(`摘要：${result.summary}`);
  console.log(`记忆同步：${result.synced_memory ? "已同步" : "未同步"}`);
  if (result.preview) {
    console.log("");
    console.log(result.preview);
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = closeRun(args);
  if (args.json) {
    const { preview, ...summary } = result;
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printHuman(result);
  }
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
