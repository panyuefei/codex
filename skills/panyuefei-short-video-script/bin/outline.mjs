#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");
const scoreFields = ["insight", "differentiation", "visual", "evidence", "panyuefeiFit", "execution"];

function usage() {
  return `用法:
  node content-agentic/bin/outline.mjs propose [任务目录或 run_id] --input <方案 JSON> [--write] [--force] [--json]
  node content-agentic/bin/outline.mjs select [任务目录或 run_id] --choice A|B|C [--merge "融合要求"] [--write] [--force] [--json]
  node content-agentic/bin/outline.mjs reopen [任务目录或 run_id] --reason "退回原因" [--write] [--json]

说明:
  propose 写入 2-3 个可供潘越飞决策的方向方案卡。
  select 锁定一个方案，并同时锁定主轴、内容递进、画面母题、情绪线和证据边界。
  current Agent 在方案被选择前，不得进入编导前置、主笔或审核。`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {
    command: command || "",
    run: "",
    input: "",
    choice: "",
    merge: "",
    reason: "",
    write: false,
    force: false,
    json: false,
    help: false,
  };

  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--write") args.write = true;
    else if (item === "--force") args.force = true;
    else if (item === "--json") args.json = true;
    else if (["--input", "--choice", "--merge", "--reason"].includes(item)) {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
      args[item.slice(2)] = value;
    } else if (!args.run) args.run = item;
    else throw new Error(`未知参数：${item}`);
  }

  args.choice = args.choice.toUpperCase();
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

function cleanInline(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(value) {
  return cleanInline(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function extractSection(text, heading, nextHeading) {
  const pattern = nextHeading
    ? new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## ${nextHeading})`)
    : new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`);
  return text.match(pattern)?.[1]?.trim() || "";
}

function extractTaskInfo(workbench) {
  const info = {};
  const section = extractSection(workbench, "任务信息", "一页状态");
  for (const line of section.split("\n")) {
    const match = line.match(/^- ([^：]+)：(.*)$/);
    if (match) info[match[1].trim()] = match[2].trim();
  }
  return {
    topic: info["任务"] || "未命名任务",
    type: info["类型"] || "topic",
    mode: info["模式"] || "standard",
  };
}

function resolveInput(input) {
  if (!input) throw new Error("propose 需要 --input <方案 JSON>。");
  const filePath = path.isAbsolute(input) ? input : path.resolve(process.cwd(), input);
  if (!fs.existsSync(filePath)) throw new Error(`找不到方案 JSON：${filePath}`);
  return filePath;
}

function scoreTotal(proposal) {
  return scoreFields.reduce((sum, field) => sum + Number(proposal.scores?.[field] || 0), 0);
}

function bigrams(value) {
  const text = normalize(value);
  if (text.length < 2) return new Set(text ? [text] : []);
  const set = new Set();
  for (let index = 0; index < text.length - 1; index += 1) set.add(text.slice(index, index + 2));
  return set;
}

function jaccard(left, right) {
  const a = bigrams(left);
  const b = bigrams(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function requireText(errors, proposal, field, label, min = 8) {
  const value = cleanInline(proposal[field]);
  if (value.length < min) errors.push(`方案 ${proposal.id || "?"} 的${label}过短或缺失。`);
}

function validateOutlinePack(pack, taskTopic) {
  const errors = [];
  if (pack.schemaVersion !== "panyuefei.outline-gate.v1") {
    errors.push("schemaVersion 必须是 panyuefei.outline-gate.v1。");
  }

  const packTopic = normalize(pack.topic);
  const currentTopic = normalize(taskTopic);
  if (!packTopic || !currentTopic || (!packTopic.includes(currentTopic) && !currentTopic.includes(packTopic))) {
    errors.push(`方案选题与当前任务不一致：当前为“${taskTopic}”。`);
  }

  if (!Array.isArray(pack.proposals) || pack.proposals.length < 2 || pack.proposals.length > 3) {
    errors.push("proposals 必须包含 2-3 个方案。");
  }

  const proposals = Array.isArray(pack.proposals) ? pack.proposals : [];
  const ids = proposals.map((proposal) => cleanInline(proposal.id).toUpperCase());
  if (new Set(ids).size !== ids.length || ids.some((id) => !["A", "B", "C"].includes(id))) {
    errors.push("方案 id 必须是互不重复的 A、B、C。");
  }

  for (const proposal of proposals) {
    proposal.id = cleanInline(proposal.id).toUpperCase();
    requireText(errors, proposal, "name", "方案名", 2);
    requireText(errors, proposal, "surfaceTopic", "表层题目");
    requireText(errors, proposal, "realQuestion", "真正命题");
    requireText(errors, proposal, "oneSentenceTopic", "一句话选题");
    requireText(errors, proposal, "coreJudgment", "核心判断");
    requireText(errors, proposal, "whyWorth", "选题价值");
    requireText(errors, proposal, "differentiation", "差异化空位");
    requireText(errors, proposal, "firstFiveSeconds", "前 5 秒");
    requireText(errors, proposal, "signatureScene", "标志性场面");
    requireText(errors, proposal, "visualMotif", "贯穿母题");
    requireText(errors, proposal, "emotionArc", "情绪曲线");
    requireText(errors, proposal, "brandPath", "品牌/商业路径", 3);
    requireText(errors, proposal, "ending", "结尾判断");
    requireText(errors, proposal, "evidenceBoundary", "证据边界");
    requireText(errors, proposal, "risks", "主要风险", 4);

    if (!Array.isArray(proposal.beats) || proposal.beats.length < 3 || proposal.beats.length > 6) {
      errors.push(`方案 ${proposal.id || "?"} 的 beats 必须有 3-6 幕。`);
    } else {
      for (const [index, beat] of proposal.beats.entries()) {
        for (const field of ["label", "content", "visual", "evidence"]) {
          if (cleanInline(beat?.[field]).length < 2) {
            errors.push(`方案 ${proposal.id} 第 ${index + 1} 幕缺少 ${field}。`);
          }
        }
      }
    }

    for (const field of scoreFields) {
      const value = Number(proposal.scores?.[field]);
      if (!Number.isFinite(value) || value < 0 || value > 10) {
        errors.push(`方案 ${proposal.id} 的 scores.${field} 必须是 0-10。`);
      }
    }

    const generic = `${proposal.firstFiveSeconds}\n${proposal.signatureScene}\n${proposal.visualMotif}`;
    if (/待补|待定|一个震撼|科技感画面|相关素材|产品画面|快速混剪|大字标题/.test(generic)) {
      errors.push(`方案 ${proposal.id} 的画面仍是占位或通用模板，必须改成本题专属动作、证据或场面。`);
    }
  }

  for (let left = 0; left < proposals.length; left += 1) {
    for (let right = left + 1; right < proposals.length; right += 1) {
      const a = proposals[left];
      const b = proposals[right];
      const aCore = `${a.realQuestion}${a.coreJudgment}${a.signatureScene}${a.visualMotif}`;
      const bCore = `${b.realQuestion}${b.coreJudgment}${b.signatureScene}${b.visualMotif}`;
      if (normalize(a.coreJudgment) === normalize(b.coreJudgment)) {
        errors.push(`方案 ${a.id} 与 ${b.id} 使用了相同核心判断，不是真正的方向选择。`);
      }
      if (jaccard(aCore, bCore) > 0.76) {
        errors.push(`方案 ${a.id} 与 ${b.id} 过于相似；必须改变命题、叙事发动机或标志性场面。`);
      }
    }
  }

  const recommended = cleanInline(pack.recommended).toUpperCase();
  if (!ids.includes(recommended)) errors.push("recommended 必须指向现有方案。");
  if (cleanInline(pack.recommendationReason).length < 8) errors.push("recommendationReason 需要解释推荐理由。");
  if (recommended && proposals.length) {
    const selected = proposals.find((proposal) => proposal.id === recommended);
    const maxScore = Math.max(...proposals.map(scoreTotal));
    if (selected && scoreTotal(selected) < maxScore) {
      errors.push("推荐方案不是总分最高方案；如要逆分推荐，先调整评分或方案。");
    }
  }

  return { ok: errors.length === 0, errors, recommended };
}

function compactBeat(beat, index) {
  return `${index + 1}. ${cleanInline(beat.label)}：${cleanInline(beat.content)}`;
}

function scoreLabel(proposal) {
  const scores = proposal.scores;
  return [
    `洞察 ${scores.insight}`,
    `差异 ${scores.differentiation}`,
    `画面 ${scores.visual}`,
    `证据 ${scores.evidence}`,
    `潘越飞适配 ${scores.panyuefeiFit}`,
    `执行 ${scores.execution}`,
    `总分 ${scoreTotal(proposal)}/60`,
  ].join("｜");
}

function formatProposal(proposal, recommended) {
  return [
    `### 方案 ${proposal.id}｜${cleanInline(proposal.name)}${proposal.id === recommended ? "（Agent 推荐）" : ""}`,
    ``,
    `- 表层题目：${cleanInline(proposal.surfaceTopic)}`,
    `- 真正命题：${cleanInline(proposal.realQuestion)}`,
    `- 一句话选题：${cleanInline(proposal.oneSentenceTopic)}`,
    `- 核心判断：${cleanInline(proposal.coreJudgment)}`,
    `- 为什么值得做：${cleanInline(proposal.whyWorth)}`,
    `- 潘越飞差异化空位：${cleanInline(proposal.differentiation)}`,
    `- 内容递进：${proposal.beats.map(compactBeat).join(" -> ")}`,
    `- 前 5 秒：${cleanInline(proposal.firstFiveSeconds)}`,
    `- 标志性场面：${cleanInline(proposal.signatureScene)}`,
    `- 贯穿母题：${cleanInline(proposal.visualMotif)}`,
    `- 情绪曲线：${cleanInline(proposal.emotionArc)}`,
    `- 品牌/商业路径：${cleanInline(proposal.brandPath)}`,
    `- 证据边界：${cleanInline(proposal.evidenceBoundary)}`,
    `- 主要风险：${cleanInline(proposal.risks)}`,
    `- 结尾判断：${cleanInline(proposal.ending)}`,
    `- 方案评分：${scoreLabel(proposal)}`,
  ].join("\n");
}

function formatProposalSection(pack, validation) {
  return [
    `【方向方案卡】`,
    ``,
    ...pack.proposals.flatMap((proposal) => [formatProposal(proposal, validation.recommended), ``]),
    `- Agent 推荐：方案 ${validation.recommended}`,
    `- 推荐理由：${cleanInline(pack.recommendationReason)}`,
    `- 决策规则：未选择前不进入编导和写稿；可以选 A/B/C，也可以提出融合要求。`,
    ``,
    `【选择结果】`,
    `- 状态：待潘越飞选择`,
    `- 选中方案：`,
    `- 融合要求：`,
    `- 选择时间：`,
    ``,
    `【选中方案详细大纲】`,
    ``,
  ].join("\n");
}

function formatSelectedSection(pack, proposal, merge, now) {
  const beatLines = proposal.beats.flatMap((beat, index) => [
    `### 第 ${index + 1} 幕｜${cleanInline(beat.label)}`,
    `- 内容任务：${cleanInline(beat.content)}`,
    `- 画面任务：${cleanInline(beat.visual)}`,
    `- 证据任务：${cleanInline(beat.evidence)}`,
    ``,
  ]);
  return [
    `【方向方案卡】`,
    ``,
    ...pack.proposals.flatMap((item) => [formatProposal(item, pack.recommended), ``]),
    `- Agent 推荐：方案 ${cleanInline(pack.recommended).toUpperCase()}`,
    `- 推荐理由：${cleanInline(pack.recommendationReason)}`,
    ``,
    `【选择结果】`,
    `- 状态：已锁定`,
    `- 选中方案：${proposal.id}｜${cleanInline(proposal.name)}`,
    `- 融合要求：${cleanInline(merge) || "无，按选中方案执行"}`,
    `- 选择时间：${now}`,
    ``,
    `【选中方案详细大纲】`,
    ``,
    `- 表层题目：${cleanInline(proposal.surfaceTopic)}`,
    `- 真正命题：${cleanInline(proposal.realQuestion)}`,
    `- 一句话选题：${cleanInline(proposal.oneSentenceTopic)}`,
    `- 核心判断：${cleanInline(proposal.coreJudgment)}`,
    `- 选题价值：${cleanInline(proposal.whyWorth)}`,
    `- 差异化空位：${cleanInline(proposal.differentiation)}`,
    `- 前 5 秒：${cleanInline(proposal.firstFiveSeconds)}`,
    `- 标志性场面：${cleanInline(proposal.signatureScene)}`,
    `- 贯穿母题：${cleanInline(proposal.visualMotif)}`,
    `- 情绪曲线：${cleanInline(proposal.emotionArc)}`,
    `- 品牌/商业路径：${cleanInline(proposal.brandPath)}`,
    `- 证据边界：${cleanInline(proposal.evidenceBoundary)}`,
    `- 风险控制：${cleanInline(proposal.risks)}`,
    ...(merge ? [`- 融合执行：${cleanInline(merge)}`] : []),
    ``,
    ...beatLines,
    `- 收尾判断：${cleanInline(proposal.ending)}`,
    ``,
  ].join("\n");
}

function replaceSection(markdown, heading, nextHeading, body) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const next = nextHeading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`## ${escaped}\\s*[\\s\\S]*?(?=\\n## ${next})`);
  if (!pattern.test(markdown)) throw new Error(`工作台缺少 ## ${heading} 区块。`);
  return markdown.replace(pattern, `## ${heading}\n\n${body.trim()}\n`);
}

function replaceMainAxis(markdown, proposal) {
  return markdown
    .replace(/- 一句话主轴：.*/, `- 一句话主轴：${cleanInline(proposal.coreJudgment)}`)
    .replace(/- 切入角度：.*/, `- 切入角度：${cleanInline(proposal.oneSentenceTopic)}`)
    .replace(/- 结尾判断：.*/, `- 结尾判断：${cleanInline(proposal.ending)}`);
}

function replaceWriterDirection(markdown, proposal, merge) {
  const line = [
    `1. 已选方案 ${proposal.id}｜${cleanInline(proposal.name)}：${cleanInline(proposal.oneSentenceTopic)}`,
    merge ? `2. 融合要求：${cleanInline(merge)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const pattern = /【方向候选】\s*[\s\S]*?\n【终稿】/;
  if (!pattern.test(markdown)) throw new Error("工作台缺少主笔方向候选区块。");
  return markdown.replace(pattern, `【方向候选】\n\n${line}\n\n【终稿】`);
}

function updateOnePage(markdown, stage, nextAction, risk) {
  return markdown
    .replace(/- 当前阶段：.*/, `- 当前阶段：${stage}`)
    .replace(/- 下一步：.*/, `- 下一步：${nextAction}`)
    .replace(/- 最大风险：.*/, `- 最大风险：${risk}`);
}

function propose(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.outline_selected && !args.force) throw new Error("方案已经锁定；如需重新出方案，请先 reopen 或加 --force。");

  const inputFile = resolveInput(args.input);
  const pack = readJson(inputFile);
  const task = extractTaskInfo(workbench);
  const validation = validateOutlinePack(pack, task.topic);
  if (!validation.ok) throw new Error(`方案大纲未通过校验：\n- ${validation.errors.join("\n- ")}`);

  pack.recommended = validation.recommended;
  const section = formatProposalSection(pack, validation);
  const updated = updateOnePage(
    replaceSection(workbench, "方案大纲", "主笔", section),
    "方案大纲待选择",
    "把 2-3 个方向方案卡交给潘越飞选择；未选择前不进入编导和写稿。",
    "方向尚未锁定，过早写稿会把结构选择变成句子润色。",
  );
  const now = new Date().toISOString();
  const storedFile = path.join(runDir, "outline-proposals.json");

  if (args.write) {
    fs.writeFileSync(workbenchPath, updated);
    writeJson(storedFile, pack);
    writeJson(statusPath, {
      ...status,
      current_stage: "outline_selection_pending",
      next_action: "把方向方案卡交给潘越飞选择；可以选 A/B/C，也可以给融合要求。",
      outline_gate_required: true,
      outline_status: "selection_pending",
      outline_proposed: true,
      outline_selected: false,
      outline_count: pack.proposals.length,
      outline_recommended: validation.recommended,
      outline_proposals_file: path.relative(runDir, storedFile),
      outline_source_file: inputFile,
      outline_revisit_required: false,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    outline_count: pack.proposals.length,
    recommended: validation.recommended,
    scores: Object.fromEntries(pack.proposals.map((proposal) => [proposal.id, scoreTotal(proposal)])),
    source_file: inputFile,
    stored_file: storedFile,
    outline_section: section,
  };
}

function loadStoredPack(runDir, status) {
  const relative = status.outline_proposals_file || "outline-proposals.json";
  const filePath = path.isAbsolute(relative) ? relative : path.join(runDir, relative);
  if (!fs.existsSync(filePath)) throw new Error("找不到已生成的方向方案，请先运行 outline.mjs propose。");
  return { pack: readJson(filePath), filePath };
}

function select(args) {
  if (!["A", "B", "C"].includes(args.choice)) throw new Error("select 需要 --choice A|B|C。");
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.outline_selected && !args.force) throw new Error("方案已经锁定；如需改选，请加 --force 或先 reopen。");

  const { pack, filePath } = loadStoredPack(runDir, status);
  const validation = validateOutlinePack(pack, extractTaskInfo(workbench).topic);
  if (!validation.ok) throw new Error(`已存方案未通过校验：\n- ${validation.errors.join("\n- ")}`);
  const proposal = pack.proposals.find((item) => item.id === args.choice);
  if (!proposal) throw new Error(`方案 ${args.choice} 不存在。`);

  const now = new Date().toISOString();
  const section = formatSelectedSection(pack, proposal, args.merge, now);
  let updated = replaceSection(workbench, "方案大纲", "主笔", section);
  updated = replaceMainAxis(updated, proposal);
  updated = replaceWriterDirection(updated, proposal, args.merge);
  updated = updateOnePage(
    updated,
    "方案大纲已锁定，等待主创/编导前置",
    "根据选中方案生成本题创意简报；主创和编导不得另起一条与大纲冲突的故事线。",
    cleanInline(proposal.risks),
  );

  if (args.write) {
    fs.writeFileSync(workbenchPath, updated);
    writeJson(statusPath, {
      ...status,
      current_stage: "creative_prewrite_pending",
      next_action: "依据选中方案、事实边界和画面母题生成本题创意简报，再进入编导前置。",
      outline_gate_required: true,
      outline_status: "selected",
      outline_proposed: true,
      outline_selected: true,
      outline_selected_id: proposal.id,
      outline_selected_name: cleanInline(proposal.name),
      outline_selected_axis: cleanInline(proposal.coreJudgment),
      outline_merge: cleanInline(args.merge),
      outline_selected_at: now,
      outline_revisit_required: false,
      editor_axis: cleanInline(proposal.coreJudgment),
      editor_angle: cleanInline(proposal.oneSentenceTopic),
      editor_ending: cleanInline(proposal.ending),
      outline_proposals_file: path.relative(runDir, filePath),
      director_prewrite_ready: false,
      creative_source: "",
      creative_brief_file: "",
      originality_audit_passed: false,
      writer_source: "",
      writer_input_file: "",
      has_review: false,
      review_passed: false,
      publish_ready: false,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    selected: proposal.id,
    selected_name: cleanInline(proposal.name),
    recommended: validation.recommended,
    followed_recommendation: proposal.id === validation.recommended,
    merge: cleanInline(args.merge),
    axis: cleanInline(proposal.coreJudgment),
    outline_section: section,
  };
}

function reopen(args) {
  if (!cleanInline(args.reason)) throw new Error("reopen 需要 --reason。");
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  const now = new Date().toISOString();
  const outlineSection = extractSection(workbench, "方案大纲", "主笔")
    .replace(/- 状态：已锁定/, "- 状态：需要重选")
    .replace(/- 融合要求：.*/, `- 融合要求：退回原因：${cleanInline(args.reason)}`);
  const updated = updateOnePage(
    replaceSection(workbench, "方案大纲", "主笔", outlineSection),
    "方案大纲需要重选",
    "根据新反馈修订 2-3 个方向方案；未重新选择前不进入编导和写稿。",
    cleanInline(args.reason),
  );

  if (args.write) {
    fs.writeFileSync(workbenchPath, updated);
    writeJson(statusPath, {
      ...status,
      current_stage: "outline_revision_required",
      next_action: "根据新反馈修订方向方案并重新选择。",
      outline_status: "revision_required",
      outline_selected: false,
      outline_revisit_required: true,
      outline_reopen_reason: cleanInline(args.reason),
      director_prewrite_ready: false,
      creative_source: "",
      creative_brief_file: "",
      originality_audit_passed: false,
      writer_source: "",
      writer_input_file: "",
      has_review: false,
      review_passed: false,
      publish_ready: false,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    status: "revision_required",
    reason: cleanInline(args.reason),
  };
}

function printHuman(result) {
  if (result.outline_count) {
    console.log(`${result.wrote ? "已写入" : "预览"} ${result.outline_count} 个方向方案。`);
    console.log(`Agent 推荐：方案 ${result.recommended}`);
    console.log(`工作台：${result.workbench}`);
    return;
  }
  if (result.selected) {
    console.log(`${result.wrote ? "已锁定" : "预览选择"}方案 ${result.selected}｜${result.selected_name}`);
    console.log(`主轴：${result.axis}`);
    console.log(`工作台：${result.workbench}`);
    return;
  }
  console.log(`${result.wrote ? "已退回" : "预览退回"}方案大纲：${result.reason}`);
  console.log(`工作台：${result.workbench}`);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    process.exit(0);
  }

  let result;
  if (args.command === "propose") result = propose(args);
  else if (args.command === "select") result = select(args);
  else if (args.command === "reopen") result = reopen(args);
  else throw new Error(`未知命令：${args.command}`);

  if (args.json) {
    const { outline_section, ...summary } = result;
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
