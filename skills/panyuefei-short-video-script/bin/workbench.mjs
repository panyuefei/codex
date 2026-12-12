#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { analyzeScriptMetrics, extractFinalScript, verifyLockedSegments } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");
const templatePath = path.join(rootDir, "templates", "workbench.md");

function usage() {
  return `用法:
  node content-agentic/bin/workbench.mjs start "选题" [选项]
  node content-agentic/bin/workbench.mjs status [任务目录或 run_id] [--json]
  node content-agentic/bin/workbench.mjs note [任务目录或 run_id] [--feedback 文本] [--rule 文本] [--write]
  node content-agentic/bin/workbench.mjs finalize [任务目录或 run_id] [--source 文本] [--reason 文本] [--write]

常用选项:
  --type topic|client|revision|shorttext   任务类型，默认 topic
  --mode fast|standard|deep       运行模式，默认 standard
  --agent-profile current|legacy-pre-video  Agent 版本，默认 current
  --platforms "视频号,小红书"      目标平台
  --audience "目标受众"           目标受众
  --source "客户/品牌/服务商/自我"  note/finalize 的反馈来源
  --keep "要保留的内容"             本轮明确接受或不能动的部分
  --change "要修改的内容"           本轮明确要改的部分
  --new-info "新增事实/口径"        本轮新增信息，自动判断是否需要回情报雷达
  --brief "新的 brief 理解"         本轮对项目需求的理解更新
  --decision revise|accepted|final  本轮处理结论
  --reason "终稿确认理由"           finalize 的确认理由
  --write                         note 命令写入工作台；不加只预览
  --json                          输出 JSON 摘要

说明:
  单 Agentic 工作台只创建一个 workbench.md 和一个 status.json，避免多 Agent 派单式交接。
  current 标准/深度短视频默认启用方案大纲决策闸门，未选择方向前不进入编导和主笔。
  短图文任务可使用 --type shorttext 或 --platforms "短图文"。`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {
    command: command || "",
    topic: "",
    run: "",
    type: "topic",
    mode: "standard",
    agentProfile: "current",
    platforms: "视频号",
    audience: "",
    feedback: "",
    rule: "",
    source: "",
    keep: "",
    change: "",
    newInfo: "",
    brief: "",
    decision: "",
    reason: "",
    write: false,
    json: false,
    help: false,
  };

  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (
      [
        "--type",
        "--mode",
        "--agent-profile",
        "--platforms",
        "--audience",
        "--feedback",
        "--rule",
        "--source",
        "--keep",
        "--change",
        "--new-info",
        "--brief",
        "--decision",
        "--reason",
      ].includes(item)
    ) {
      const key = item === "--new-info" ? "newInfo" : item === "--agent-profile" ? "agentProfile" : item.slice(2);
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
      args[key] = value;
    } else if (args.command === "start" && !args.topic) {
      args.topic = item;
    } else if (["status", "note", "finalize"].includes(args.command) && !args.run) {
      args.run = item;
    } else {
      throw new Error(`未知参数：${item}`);
    }
  }

  return args;
}

function validateAgentProfile(profile) {
  if (!["current", "legacy-pre-video"].includes(profile)) {
    throw new Error("--agent-profile 只能是 current 或 legacy-pre-video");
  }
}

function requiresOutlineGate(args) {
  if (args.agentProfile !== "current") return false;
  if (args.mode === "fast") return false;
  if (/shorttext|短图文/i.test(`${args.type}\n${args.platforms}`)) return false;
  if (/revision|改稿/i.test(args.type)) return false;
  return true;
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
  ].join("");
}

function slugify(text) {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "content-task";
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
    if (!latest) throw new Error("还没有单 Agentic 工作台，请先 start 一个任务。");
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

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function extractSection(text, heading, nextHeading) {
  const pattern = nextHeading
    ? new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## ${nextHeading})`)
    : new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`);
  return text.match(pattern)?.[1]?.trim() || "";
}

function extractFinal(workbench) {
  return extractFinalScript(workbench);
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

function appendToSection(workbench, heading, block, beforeHeading) {
  const current = extractSection(workbench, heading);
  const body = [current, block.trim()].filter(Boolean).join("\n\n");
  return replaceOrInsertSection(workbench, heading, body, beforeHeading);
}

function needsRadar(newInfo) {
  const text = newInfo;
  if (!cleanInline(text)) return false;
  return /https?:\/\/|官方|发布|上线|价格|金额|估值|融资|上市|财报|政策|监管|比例|同比|环比|增长|下降|\d/.test(text);
}

function countIterations(workbench) {
  return (extractSection(workbench, "迭代日志").match(/改稿回合/g) || []).length;
}

function isStructuralFeedback({ brief = "", change = "", feedback = "" }) {
  if (cleanInline(brief)) return true;
  const text = `${change}\n${feedback}`;
  const structuralObject =
    "主轴|核心观点|核心判断|选题|方向|角度|结构|叙事|大纲|品牌融入|广告融入|植入路径|开头逻辑|结尾逻辑|目标受众|平台目标";
  const actionFirst = new RegExp(
    `(?:重做|重写|重排|重构|重新分配|调整|改变|修改|推翻|更换|换掉).{0,12}(?:${structuralObject})`,
  );
  const objectFirst = new RegExp(
    `(?:${structuralObject}).{0,12}(?:要改|需要改|需重做|不成立|不对|有问题|失焦|失衡|太重|过重|太少|不足|重做|重排|重构|调整|修改|改变)`,
  );
  const ratioFeedback =
    /内容比例|整体比例|篇幅分配|前轻后重|前后失衡|头重脚轻|品牌.{0,8}(?:太多|过多|偏多|太重|过重)|广告.{0,8}(?:太多|过多|偏多|太重|过重)|现场.{0,12}(?:太少|不够|不足|比例)|洞见.{0,12}(?:太少|不够|不足|比例)|参展.{0,12}(?:太少|不够|不足|比例)/;
  const entryTiming = /品牌|广告/.test(text) && /出来|进入|出现/.test(text) && /太早|太晚|生硬|突然|割裂/.test(text);
  return actionFirst.test(text) || objectFirst.test(text) || ratioFeedback.test(text) || entryTiming;
}

function renderWorkbench(args, runId, createdAt) {
  const template = readText(templatePath);
  return template
    .replace("- 任务：", `- 任务：${args.topic}`)
    .replace("- 类型：", `- 类型：${args.type}`)
    .replace("- 模式：", `- 模式：${args.mode}`)
    .replace("- 平台：", `- 平台：${args.platforms}`)
    .replace("- 受众：", `- 受众：${args.audience || "未指定"}`)
    .replace("- Agent 版本：", `- Agent 版本：${args.agentProfile}`)
    .replace("- 创建时间：", `- 创建时间：${createdAt}`)
    .replace("- 下一步：", "- 下一步：主编模块先做基线判断，决定是否调用情报雷达。")
    .replace("- 最大风险：", "- 最大风险：待主编判断。")
    .replace("- 是否需要情报雷达：", `- 是否需要情报雷达：${args.mode === "deep" ? "是" : "待判断"}`)
    .concat(`\n<!-- run_id: ${runId} -->\n`);
}

function start(args) {
  if (!args.topic) throw new Error("start 需要一个选题或任务名。");
  validateAgentProfile(args.agentProfile);
  const runId = `${timestamp()}-${slugify(args.topic)}`;
  const runDir = path.join(runsDir, runId);
  const createdAt = new Date().toISOString();
  const outlineGateRequired = requiresOutlineGate(args);

  fs.mkdirSync(runDir, { recursive: true });
  const workbench = renderWorkbench(args, runId, createdAt);
  fs.writeFileSync(path.join(runDir, "workbench.md"), workbench);

  const status = {
    schema_version: "content.agentic.run.v1",
    run_id: runId,
    topic: args.topic,
    type: args.type,
    mode: args.mode,
    agent_profile: args.agentProfile,
    platforms: args.platforms,
    audience: args.audience,
    current_stage: "chief_editor_baseline",
    next_action: "主控 Agentic 先做主编基线判断，再决定是否进入情报雷达、主笔、审核或运营模块。",
    outline_gate_required: outlineGateRequired,
    outline_status: outlineGateRequired ? "not_started" : "skipped",
    outline_proposed: false,
    outline_selected: false,
    outline_revisit_required: false,
    workbench: "workbench.md",
    created_at: createdAt,
    updated_at: createdAt,
  };
  writeJson(path.join(runDir, "status.json"), status);

  return { ...status, run_dir: runDir };
}

function status(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const data = readJson(statusPath, {});
  const workbenchPath = path.join(runDir, data.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  const finalSection = extractFinal(workbench);
  const visualSection = workbench.match(/## 画面设计\s*([\s\S]*?)\n## 审核/)?.[1]?.trim() || "";
  const reviewSection =
    workbench.match(/## 审核\s*([\s\S]*?)(?=\n## (?:迭代日志|终稿确认|运营包装))/)?.[1]?.trim() || "";
  const hasFinal = finalSection.length > 80;
  const finishedVideoSection = extractSection(workbench, "成片反馈回流");
  const hasVisualDesign =
    /视觉主轴：\S/.test(visualSection) && /第一镜头：\S/.test(visualSection) && /P0 必拍：\S/.test(visualSection);
  const hasReview = /能否交付：\s*(是|否|可以|不可以|通过|不通过)/.test(reviewSection);
  const reviewPassed = /能否交付：\s*(是|可以|通过)(?:\s|$|[，。；,;])/.test(reviewSection);
  const reviewInvalidated =
    data.current_stage === "iteration_recorded" &&
    !data.publish_ready &&
    (data.has_review === false || data.review_passed === false);

  return {
    run_id: data.run_id || path.basename(runDir),
    topic: data.topic || "未记录",
    type: data.type || "unknown",
    mode: data.mode || "standard",
    agent_profile: data.agent_profile || "legacy-pre-video",
    platforms: data.platforms || "",
    content_type: data.content_type || "",
    run_dir: runDir,
    current_stage: data.finished_video_reviewed
      ? "finished_video_reviewed"
      : data.feedback_imported
        ? "feedback_imported"
        : data.completed
          ? "completed"
          : data.publish_ready
            ? "publish_ready"
            : data.final_accepted
              ? "final_accepted"
              : data.operations_ready
                ? "operations_ready"
                : data.current_stage === "iteration_recorded"
                  ? "iteration_recorded"
                  : hasFinal && reviewPassed
                    ? "ready_for_delivery"
                    : data.current_stage || "in_progress",
    next_action: data.next_action || "继续在 workbench.md 内推进。",
    workbench: workbenchPath,
    has_final: hasFinal,
    outline_gate_required: Boolean(data.outline_gate_required),
    outline_status: data.outline_status || (data.outline_gate_required ? "not_started" : "skipped"),
    outline_proposed: Boolean(data.outline_proposed),
    outline_selected: Boolean(data.outline_selected),
    outline_count: Number(data.outline_count || 0),
    outline_recommended: data.outline_recommended || "",
    outline_selected_id: data.outline_selected_id || "",
    outline_selected_name: data.outline_selected_name || "",
    outline_merge: data.outline_merge || "",
    outline_revisit_required: Boolean(data.outline_revisit_required),
    director_prewrite_ready: Boolean(data.director_prewrite_ready),
    creative_source: data.creative_source || "",
    creative_brief_file: data.creative_brief_file || "",
    originality_audit_passed: Boolean(data.originality_audit_passed),
    writer_source: data.writer_source || "",
    writer_input_file: data.writer_input_file || "",
    director_model: data.director_model || "",
    director_model_label: data.director_model_label || "",
    visual_blueprint_ready: Boolean(data.visual_blueprint_ready),
    emotion_arc: data.emotion_arc || "",
    has_visual_design: hasVisualDesign,
    has_review: reviewInvalidated ? false : hasReview,
    review_passed: reviewInvalidated ? false : reviewPassed,
    publish_ready: Boolean(data.publish_ready),
    publish_dir: data.publish_dir || "",
    publish_platforms: data.publish_platforms || "",
    completed: Boolean(data.completed),
    completed_at: data.completed_at || "",
    delivery_summary: data.delivery_summary || "",
    memory_synced: Boolean(data.memory_synced),
    memory_synced_at: data.memory_synced_at || "",
    visual_memory_synced: Boolean(data.visual_memory_synced),
    finished_video_reviewed: Boolean(data.finished_video_reviewed || /是否已复盘：是/.test(finishedVideoSection)),
    finished_video_feedback_count: Number(data.finished_video_feedback_count || (finishedVideoSection.match(/finished-video-source/g) || []).length),
    finished_video_file: data.finished_video_file || "",
    visual_feedback_confidence: data.visual_feedback_confidence || "",
    feedback_imported: Boolean(data.feedback_imported),
    feedback_sources: Number(data.feedback_sources || 0),
    feedback_comments: Number(data.feedback_comments || 0),
    feedback_file: data.feedback_file || "",
    feedback_files: data.feedback_files || [],
    feedback_updated_at: data.feedback_updated_at || "",
    iteration_count: Number(data.iteration_count || countIterations(workbench)),
    revision_needs_radar: Boolean(data.revision_needs_radar),
    final_accepted: Boolean(data.final_accepted),
    final_accepted_at: data.final_accepted_at || "",
    operations_ready: Boolean(data.operations_ready),
    operations_platforms: data.operations_platforms || "",
    updated_at: data.updated_at || "",
  };
}

function note(args) {
  const runDir = resolveRun(args.run);
  if (!args.feedback && !args.rule && !args.keep && !args.change && !args.newInfo && !args.brief) {
    throw new Error("note 至少需要 --feedback、--rule、--keep、--change、--new-info 或 --brief。");
  }
  const statusPath = path.join(runDir, "status.json");
  const data = readJson(statusPath, {});
  const workbenchPath = path.join(runDir, data.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  const now = new Date().toISOString();
  const iterationNumber = countIterations(workbench) + 1;
  const radar = needsRadar(args.newInfo);
  const structuralChange = isStructuralFeedback(args);
  const currentProfile = (data.agent_profile || "legacy-pre-video") === "current";
  const outlineRevisit = Boolean((currentProfile && structuralChange) || (data.outline_gate_required && radar));
  const invalidatesDownstream = Boolean(
    args.change || args.brief || args.newInfo || args.decision === "revise" || outlineRevisit,
  );
  const destination = radar
    ? outlineRevisit
      ? "情报雷达复核新增事实，再回方案大纲复核或重选。"
      : "情报雷达复核新增事实，再回主编/主笔。"
    : outlineRevisit
      ? "退回方案大纲，保留已接受部分，重做方向选择后再进入编导和主笔。"
      : args.change || args.brief
      ? "按本轮反馈改稿，必要时重跑编导和审核。"
      : "仅记录为已接受反馈或风格记忆候选。";
  const block = [
    `### ${now}｜改稿回合 ${iterationNumber}`,
    ``,
    `- 反馈来源：${args.source || "未指定"}`,
    ...(args.feedback ? [`- 用户反馈：${args.feedback}`] : []),
    ...(args.keep ? [`- 必须保留：${args.keep}`] : []),
    ...(args.change ? [`- 必须修改：${args.change}`] : []),
    ...(args.newInfo ? [`- 新增信息/事实：${args.newInfo}`] : []),
    ...(args.brief ? [`- Brief 理解更新：${args.brief}`] : []),
    ...(args.rule ? [`- 可沉淀规则：${args.rule}`] : []),
    ...(args.decision ? [`- 本轮结论：${args.decision}`] : []),
    `- 是否需要情报雷达：${radar ? "是" : "否"}`,
    `- 是否需要重开方案大纲：${outlineRevisit ? "是" : "否"}`,
    `- 处理去向：${destination}`,
    ``,
  ].join("\n");

  if (args.write) {
    fs.writeFileSync(workbenchPath, appendToSection(workbench, "迭代日志", block, "终稿确认"));
    writeJson(statusPath, {
      ...data,
      ...(invalidatesDownstream
        ? {
            has_review: false,
            review_passed: false,
            review_file: "",
            publish_ready: false,
            publish_dir: "",
            publish_platforms: "",
            operations_ready: false,
            operations_platforms: "",
            completed: false,
            completed_at: "",
            delivery_summary: "",
            final_accepted: false,
            final_accepted_at: "",
            memory_synced: false,
            memory_synced_at: "",
            ...(outlineRevisit
              ? {
                  outline_gate_required: true,
                  outline_status: radar ? "evidence_refresh_required" : "revision_required",
                  outline_selected: false,
                  outline_revisit_required: true,
                  director_prewrite_ready: false,
                  creative_source: "",
                  creative_brief_file: "",
                  originality_audit_passed: false,
                  writer_source: "",
                  writer_input_file: "",
                }
              : {}),
          }
        : {}),
      current_stage: "iteration_recorded",
      next_action: destination,
      iteration_count: iterationNumber,
      last_iteration_source: args.source || data.last_iteration_source || "",
      revision_needs_radar: Boolean(radar),
      updated_at: now,
    });
  }

  return {
    run_id: data.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    iteration: iterationNumber,
    needs_radar: radar,
    destination,
    note: block.trim(),
  };
}

function finalize(args) {
  if (!args.source?.trim()) throw new Error("终稿确认须记录用户、客户或已发布版本的明确确认来源。");
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const data = readJson(statusPath, {});
  const workbenchPath = path.join(runDir, data.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  const finalText = extractFinal(workbench);
  if (finalText.length < 80) throw new Error("终稿确认需要工作台里已有完整终稿。");
  const constraints = readJson(path.join(runDir, "constraints.json"), {});
  const lockAudit = verifyLockedSegments(finalText, constraints.locked_segments || []);
  if (lockAudit.required && !lockAudit.ok) {
    const failed = lockAudit.failures.map((item) => `${item.id}:${item.status}`).join("、");
    throw new Error(`终稿不能确认：锁定内容校验失败（${failed}）。`);
  }
  const metrics = analyzeScriptMetrics(finalText);
  const now = new Date().toISOString();
  const body = [
    `- 是否确认：是`,
    `- 确认来源：${args.source || "未指定"}`,
    `- 确认时间：${now}`,
    `- 确认理由：${args.reason || "已获得明确版本确认。"}`,
    `- 最终版本口播字数：${metrics.spoken_chars}`,
    `- 画面备注字数：${metrics.visual_note_chars}`,
    `- 锁定内容校验：${lockAudit.required ? `通过（${lockAudit.matched}/${lockAudit.checked}）` : "未配置"}`,
    `- 记忆同步状态：待同步`,
    ``,
  ].join("\n");

  if (args.write) {
    fs.writeFileSync(workbenchPath, replaceOrInsertSection(workbench, "终稿确认", body, "运营包装"));
    // 定稿单独存一份，供成对学习用（pair.mjs save 会读它）。
    fs.writeFileSync(path.join(runDir, "final.md"), `${finalText}\n`);
    const hasFirstDraft = Boolean(data.first_draft_hash);
    writeJson(statusPath, {
      ...data,
      current_stage: "final_accepted",
      next_action: hasFirstDraft
        ? "运行 pair.mjs save 存成对；再运行 memory.mjs sync，把终稿、迭代反馈和最终确认同步到 Agent 记忆。"
        : "运行 memory.mjs sync，把终稿、迭代反馈和最终确认同步到 Agent 记忆。",
      final_accepted: true,
      final_accepted_at: now,
      final_source: args.source || "",
      final_sha256: createHash("sha256").update(finalText.trim()).digest("hex"),
      final_reason: args.reason || "",
      final_chars: metrics.spoken_chars,
      final_spoken_chars: metrics.spoken_chars,
      final_visual_note_chars: metrics.visual_note_chars,
      final_file: "final.md",
      locked_segments_checked: lockAudit.checked,
      locked_segments_passed: lockAudit.ok,
      updated_at: now,
    });
  }

  return {
    run_id: data.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    final_chars: metrics.spoken_chars,
    visual_note_chars: metrics.visual_note_chars,
    locked_segments_checked: lockAudit.checked,
    locked_segments_passed: lockAudit.ok,
    final_confirmation: body.trim(),
  };
}

function printHuman(result) {
  if (result.note) {
    console.log(result.wrote ? "已写入迭代记录：" : "预览迭代记录：");
    console.log(result.note);
    console.log(`工作台：${result.workbench}`);
    return;
  }
  if (result.final_confirmation) {
    console.log(result.wrote ? "已确认终稿：" : "预览终稿确认：");
    console.log(result.final_confirmation);
    console.log(`工作台：${result.workbench}`);
    return;
  }

  console.log(`任务：${result.run_id}`);
  console.log(`选题：${result.topic}`);
  console.log(`模式：${result.mode}`);
  console.log(`Agent 版本：${result.agent_profile || "legacy-pre-video"}`);
  console.log(`平台：${result.platforms || "未指定"}`);
  console.log(`状态：${result.current_stage}`);
  console.log(`下一步：${result.next_action}`);
  console.log(`工作台：${result.workbench || path.join(result.run_dir, "workbench.md")}`);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    process.exit(0);
  }

  let result;
  if (args.command === "start") result = start(args);
  else if (args.command === "status") result = status(args);
  else if (args.command === "note") result = note(args);
  else if (args.command === "finalize") result = finalize(args);
  else throw new Error(`未知命令：${args.command}`);

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
