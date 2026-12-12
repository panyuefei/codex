#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/ingest-radar2.mjs [任务目录或 run_id] --file <radar2.json> [选项]

常用选项:
  --report <radar2.md>  同步记录雷达 2 Markdown 报告路径
  --write               写入 workbench.md 和 status.json；不加时只预览
  --json                输出 JSON 摘要

说明:
  把 intelligence-radar-2 的外部发现结果导入“外部雷达”区块。雷达 2 只提供发现面、弱信号、平台脉搏和工具缺口；关键事实必须回流旧情报雷达核验。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    file: "",
    report: "",
    write: false,
    json: false,
    help: false,
  };

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (item === "--file" || item === "--radar2") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个 JSON 文件`);
      args.file = value;
    } else if (item === "--report") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--report 需要一个 Markdown 文件");
      args.report = value;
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
    if (!latest) throw new Error("还没有单 Agentic 工作台，请先创建任务。");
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

function resolveFile(input, label) {
  if (!input) throw new Error(`请提供 ${label}。`);
  const filePath = path.resolve(process.cwd(), input);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`找不到文件：${input}`);
  }
  return filePath;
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

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function trimText(text, max = 150) {
  const cleaned = cleanInline(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}...`;
}

function normalizePayload(data) {
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.candidates)
          ? data.candidates
          : [];
  const counts = data.counts || {};
  return {
    topic: data.topic || "",
    generated_at: data.generated_at || "",
    counts,
    items: items.map(normalizeItem),
    query_matrix: Array.isArray(data.query_matrix) ? data.query_matrix : [],
    tool_repos: Array.isArray(data.tool_repos) ? data.tool_repos : [],
  };
}

function normalizeItem(item) {
  const title = item.title || item.name || item.headline || "(无标题)";
  const snippet = item.snippet || item.summary || item.description || "";
  const platform = item.platform || item.source || item.provider || "未知来源";
  const tier = item.tier || item.citation_tier || item.class || inferTier(platform);
  return {
    title: cleanInline(title),
    url: item.url || item.link || "",
    snippet: cleanInline(snippet),
    platform: cleanInline(platform),
    tier,
    role: item.role || roleForTier(tier),
    query: item.query || "",
  };
}

function inferTier(platform) {
  const value = String(platform || "").toLowerCase();
  if (/github|tool|provider|mcp/.test(value)) return "T";
  if (/微博|小红书|抖音|b站|bilibili|知乎|reddit|youtube|twitter|x\/|hacker/.test(value)) return "C";
  if (/官方|sec|监管|交易所|gov|company/.test(value)) return "A";
  return "B";
}

function roleForTier(tier) {
  return {
    A: "一手事实",
    B: "可信报道/背景",
    C: "舆情/社区/视频",
    T: "工具/Provider",
  }[tier] || "候选";
}

function formatItem(item, max = 180) {
  const snippet = item.snippet ? `｜${trimText(item.snippet, 80)}` : "";
  const url = item.url ? `｜${item.url}` : "";
  return `- ${item.tier}｜${item.platform}｜${trimText(item.title, 80)}${snippet}${url}`;
}

function platformCounts(payload) {
  if (payload.counts?.platforms && typeof payload.counts.platforms === "object") return payload.counts.platforms;
  const counts = {};
  for (const item of payload.items) counts[item.platform] = (counts[item.platform] || 0) + 1;
  return counts;
}

function tierCounts(payload) {
  if (payload.counts?.tiers && typeof payload.counts.tiers === "object") return payload.counts.tiers;
  const counts = {};
  for (const item of payload.items) counts[item.tier] = (counts[item.tier] || 0) + 1;
  return counts;
}

function pickWeakSignals(items) {
  return items
    .filter((item) => ["B", "C", "T"].includes(item.tier))
    .filter((item) => item.title || item.snippet)
    .slice(0, 10);
}

function pickVerification(items) {
  return items
    .filter((item) => ["B", "C"].includes(item.tier))
    .filter((item) => item.url || item.title)
    .slice(0, 8);
}

function missingPlatforms(platforms) {
  const expected = ["微信公众号", "微博", "小红书", "抖音", "B站", "知乎", "Reddit", "YouTube"];
  return expected.filter((name) => !Object.keys(platforms).some((platform) => platform.includes(name)));
}

function listOrEmpty(items, emptyLine) {
  return items.length ? items.join("\n") : `- ${emptyLine}`;
}

function buildExternalSection(filePath, reportPath, payload) {
  const platforms = platformCounts(payload);
  const tiers = tierCounts(payload);
  const weakSignals = pickWeakSignals(payload.items);
  const verification = pickVerification(payload.items);
  const missing = missingPlatforms(platforms);
  const platformLine = Object.entries(platforms)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => `${name} ${count}`)
    .join("，");
  const coverage = [
    `候选 ${payload.items.length}`,
    `A=${tiers.A || 0}`,
    `B=${tiers.B || 0}`,
    `C=${tiers.C || 0}`,
    `T=${tiers.T || 0}`,
  ].join("，");
  const sourceLine = reportPath ? `${filePath}；报告：${reportPath}` : filePath;

  return [
    `## 外部雷达`,
    ``,
    `- 是否已调用：已导入雷达 2 外部发现`,
    `- 来源文件：${sourceLine}`,
    `- 覆盖统计：${coverage}`,
    `- 中文平台覆盖：${platformLine || "暂无平台覆盖统计"}`,
    `- 弱信号/内容机会：`,
    listOrEmpty(weakSignals.map((item) => formatItem(item)), "暂无弱信号。"),
    `- 工具/Provider缺口：`,
    missing.length
      ? `- 未覆盖或样本不足：${missing.join("、")}；涉及登录态、Cookie、反爬或商业 API 的渠道只能作为受控补采。`
      : "- 核心平台均有候选输入；下一步检查正文、评论和互动完整度。",
    `- 回流旧雷达核验：`,
    listOrEmpty(
      verification.map((item) => `- ${item.platform}｜${trimText(item.title, 90)}｜${item.url || "无 URL"}｜用途：先核验，再决定能否写入事实。`),
      "暂无待回流核验条目。",
    ),
    ``,
  ].join("\n");
}

function replaceSection(markdown, heading, nextSection, replacement) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const next = nextSection.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`## ${escaped}\\s*[\\s\\S]*?(?=\\n## ${next})`);
  if (!pattern.test(markdown)) throw new Error(`工作台缺少 ## ${heading} 区块。`);
  return markdown.replace(pattern, `${replacement.trimEnd()}\n`);
}

function ensureExternalSection(markdown) {
  if (markdown.includes("\n## 外部雷达")) return markdown;
  const marker = markdown.includes("\n## 方案大纲") ? "\n## 方案大纲" : "\n## 主笔";
  if (!markdown.includes(marker)) throw new Error("工作台缺少 ## 方案大纲/主笔 区块，不能插入外部雷达。");
  return markdown.replace(
    marker,
    `\n## 外部雷达\n\n- 是否已调用：\n- 来源文件：\n- 覆盖统计：\n- 中文平台覆盖：\n- 弱信号/内容机会：\n- 工具/Provider缺口：\n- 回流旧雷达核验：\n${marker}`,
  );
}

function updateOnePageStatus(markdown, payload) {
  const topSignal = pickWeakSignals(payload.items)[0];
  const risk = topSignal
    ? `雷达 2 的“${trimText(topSignal.title, 60)}”只能作角度，不能当事实；关键说法需回流旧雷达。`
    : "雷达 2 只完成发现面，关键事实仍需旧雷达或一手来源核验。";
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：外部雷达已导入，等待旧雷达核验或主编锁主轴")
    .replace(/- 下一步：.*/, "- 下一步：把雷达 2 的弱信号回流旧雷达核验，或由主编在事实边界内锁主轴。")
    .replace(/- 最大风险：.*/, `- 最大风险：${risk}`)
    .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用外部雷达，待事实核验");
}

function ingest(args) {
  const runDir = resolveRun(args.run);
  const filePath = resolveFile(args.file, "--file <radar2.json>");
  const reportPath = args.report ? resolveFile(args.report, "--report <radar2.md>") : "";
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  const normalizedWorkbench = ensureExternalSection(workbench);

  const payload = normalizePayload(readJson(filePath));
  const section = buildExternalSection(filePath, reportPath, payload);
  const replacedWorkbench = replaceSection(
    normalizedWorkbench,
    "外部雷达",
    normalizedWorkbench.includes("\n## 方案大纲") ? "方案大纲" : "主笔",
    section,
  );
  const updatedWorkbench = status.publish_ready ? replacedWorkbench : updateOnePageStatus(replacedWorkbench, payload);
  const now = new Date().toISOString();
  const tiers = tierCounts(payload);

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: status.publish_ready ? status.current_stage : "external_radar_ready",
      next_action: status.publish_ready
        ? status.next_action
        : "把雷达 2 弱信号回流旧雷达核验，或由主编在事实边界内锁主轴。",
      external_radar_file: filePath,
      external_radar_report: reportPath,
      external_radar_items: payload.items.length,
      external_radar_tiers: tiers,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    file: filePath,
    report: reportPath,
    wrote: args.write,
    items: payload.items.length,
    tiers,
    weak_signals: pickWeakSignals(payload.items).length,
    verification_items: pickVerification(payload.items).length,
    section,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}雷达 2 外部发现：${result.file}`);
  console.log(`工作台：${result.workbench}`);
  console.log(`候选：${result.items}｜弱信号：${result.weak_signals}｜回流核验：${result.verification_items}`);
  console.log("");
  console.log(result.section);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = ingest(args);
  if (args.json) {
    const { section, ...summary } = result;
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
