#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/ingest-radar.mjs [任务目录或 run_id] --bundle <情报雷达材料包目录> [选项]

常用选项:
  --write    写入 workbench.md 和 status.json；不加时只预览
  --json     输出 JSON 摘要

说明:
  把 intelligence-radar bundle 的 brief/gate/claims/plan 摘要导入单 Agentic 工作台的“情报雷达”区块。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    bundle: "",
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
    else if (item === "--bundle") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--bundle 需要一个目录");
      args.bundle = value;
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

function resolveBundle(input) {
  if (!input) throw new Error("请提供 --bundle <情报雷达材料包目录>。");
  const bundleDir = path.resolve(process.cwd(), input);
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    throw new Error(`找不到情报雷达材料包目录：${input}`);
  }
  if (!fs.existsSync(path.join(bundleDir, "manifest.json"))) {
    throw new Error(`材料包缺少 manifest.json：${bundleDir}`);
  }
  return bundleDir;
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

function fileFromManifest(bundleDir, manifest, key, fallback) {
  const named = manifest.files?.[key];
  return path.join(bundleDir, named || fallback);
}

function loadBundle(bundleDir) {
  const manifest = readJson(path.join(bundleDir, "manifest.json"));
  const gate = readJson(fileFromManifest(bundleDir, manifest, "gate_json", "gate.json"));
  const claims = readJson(fileFromManifest(bundleDir, manifest, "claims_json", "claims.json"));
  const plan = readJson(fileFromManifest(bundleDir, manifest, "plan_json", "plan.json"));
  const brief = readText(fileFromManifest(bundleDir, manifest, "brief", "brief.md"));

  return { manifest, gate, claims, plan, brief };
}

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function trimText(text, max = 180) {
  const cleaned = cleanInline(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}...`;
}

function formatClaim(claim) {
  const parts = [
    claim.type || "来源",
    claim.confidence || "",
    `[${claim.platform || "unknown"}] ${claim.title || claim.claim || "未命名来源"}`,
    claim.claim ? `主张：${claim.claim}` : "",
  ].filter(Boolean);
  const url = claim.url ? `｜${claim.url}` : "";
  const rule = claim.usage_rule ? `｜用法：${trimText(claim.usage_rule, 80)}` : "";
  return `- ${parts.join("｜")}${url}${rule}`;
}

function claimKey(claim) {
  return [claim.url || "", claim.title || "", claim.claim || ""].join("|");
}

function pickClaims(bundle) {
  const claims = Array.isArray(bundle.claims.claims) ? bundle.claims.claims : [];
  const primary = claims
    .filter((claim) => claim.citation_class === "A类可引用" || claim.type === "事实候选")
    .slice(0, 5);
  const primaryKeys = new Set(primary.map(claimKey));
  const leads = claims
    .filter((claim) => !primaryKeys.has(claimKey(claim)))
    .filter((claim) => claim.citation_class === "C类线索" || /待核验|线索/.test(claim.type || ""))
    .slice(0, 6);
  const leadKeys = new Set(leads.map(claimKey));
  const reference = claims
    .filter((claim) => !primaryKeys.has(claimKey(claim)) && !leadKeys.has(claimKey(claim)))
    .filter((claim) => claim.citation_class !== "C类线索")
    .slice(0, 8);
  return { primary, reference, leads };
}

function extractBriefList(brief, heading, limit = 8) {
  const match = brief.match(new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`));
  if (!match) return [];
  return match[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.replace(/^- /, "").trim())
    .filter(Boolean)
    .slice(0, limit);
}

function pickTasks(bundle) {
  const tasks = Array.isArray(bundle.plan.tasks) ? bundle.plan.tasks : [];
  return tasks
    .filter((task) => ["P0", "P1", "P2"].includes(task.priority))
    .slice(0, 8)
    .map((task) => {
      const title = task.title ? `｜${task.title}` : "";
      return `- ${task.priority}｜${task.type || "补采"}｜${task.platform || "跨平台"}${title}：${task.action || task.reason || "继续补齐证据。"}`;
    });
}

function listOrEmpty(items, emptyLine) {
  return items.length ? items.join("\n") : `- ${emptyLine}`;
}

function buildRadarSection(bundleDir, bundle) {
  const summary = bundle.manifest.summary || {};
  const gateStatus = bundle.gate.status || bundle.manifest.status || "未评级";
  const gateScore = bundle.gate.score ?? bundle.manifest.score ?? "未知";
  const usage = bundle.gate.recommended_usage || "可作为下游创作材料，关键事实仍需复核。";
  const { primary, reference, leads } = pickClaims(bundle);
  const comments = extractBriefList(bundle.brief, "评论样本", 8);
  const tasks = pickTasks(bundle);
  const sourceLine = [
    `来源 ${summary.sources ?? bundle.gate.generated_from?.source_count ?? "未知"}`,
    `评论/线索 ${summary.comments ?? "未知"}`,
    `A类 ${summary.primary_sources ?? "未知"}`,
    `P1 ${summary.p1 ?? bundle.gate.summary?.p1 ?? 0}`,
  ].join("，");

  return [
    `## 情报雷达`,
    ``,
    `- 是否已调用：已导入情报雷达材料包`,
    `- 材料包：${bundleDir}（${bundle.manifest.title || "未命名材料包"}；${sourceLine}）`,
    `- gate：${gateStatus}｜${gateScore}；${usage}`,
    `- A 类事实：`,
    listOrEmpty(primary.map(formatClaim), "暂无 A 类事实，不能直接写成确定事实。"),
    `- B/C 类参考：`,
    listOrEmpty([...reference, ...leads].slice(0, 10).map(formatClaim), "暂无可用参考。"),
    `- 评论/互动参考：`,
    listOrEmpty(comments.map((item) => `- ${item}`), "暂无评论样本，不能使用评论区判断。"),
    `- 仍需补采：`,
    listOrEmpty(tasks, "暂无补采任务。"),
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

function updateOnePageStatus(markdown, bundle) {
  const warnings = Array.isArray(bundle.gate.warnings) ? bundle.gate.warnings : [];
  const risk = warnings[0] || "按 gate、A 类事实和补采任务控制事实边界。";
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：情报雷达已导入，等待主编锁主轴")
    .replace(/- 下一步：.*/, "- 下一步：主编读取已导入情报包，锁定主轴后进入主笔模块。")
    .replace(/- 最大风险：.*/, `- 最大风险：${risk}`)
    .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用");
}

function ingest(args) {
  const runDir = resolveRun(args.run);
  const bundleDir = resolveBundle(args.bundle);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const bundle = loadBundle(bundleDir);
  const radarSection = buildRadarSection(bundleDir, bundle);
  const nextSection = workbench.includes("\n## 外部雷达")
    ? "外部雷达"
    : workbench.includes("\n## 方案大纲")
      ? "方案大纲"
      : "主笔";
  const replacedWorkbench = replaceSection(workbench, "情报雷达", nextSection, radarSection);
  const updatedWorkbench = status.publish_ready ? replacedWorkbench : updateOnePageStatus(replacedWorkbench, bundle);
  const summary = bundle.manifest.summary || {};
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: status.publish_ready ? status.current_stage : "chief_editor_lock_axis",
      next_action: status.publish_ready
        ? status.next_action
        : "主编读取已导入情报包，锁定主轴后进入主笔模块。",
      radar_bundle: bundleDir,
      radar_gate: bundle.gate.status || bundle.manifest.status || "",
      radar_score: bundle.gate.score ?? bundle.manifest.score ?? null,
      radar_sources: summary.sources ?? bundle.gate.generated_from?.source_count ?? null,
      radar_comments: summary.comments ?? null,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    bundle: bundleDir,
    wrote: args.write,
    gate: bundle.gate.status || bundle.manifest.status || "",
    score: bundle.gate.score ?? bundle.manifest.score ?? null,
    sources: summary.sources ?? bundle.gate.generated_from?.source_count ?? null,
    comments: summary.comments ?? null,
    primary_claims: pickClaims(bundle).primary.length,
    section: radarSection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}情报雷达材料包：${result.bundle}`);
  console.log(`工作台：${result.workbench}`);
  console.log(`gate：${result.gate || "未知"}｜${result.score ?? "未知"}`);
  console.log(`来源：${result.sources ?? "未知"}｜评论/线索：${result.comments ?? "未知"}｜A类事实：${result.primary_claims}`);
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
