#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isTechProductCritique } from "../lib/content-theme.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/lock-axis.mjs [任务目录或 run_id] [选项]

常用选项:
  --axis "一句话主轴"      手动覆盖主轴
  --angle "切入角度"       手动覆盖切入角度
  --ending "结尾判断"      手动覆盖结尾判断
  --write                  写入 workbench.md 和 status.json；不加时只预览
  --json                   输出 JSON 摘要

说明:
  读取单 Agentic 工作台中的情报雷达区块，生成主编判断。
  current 标准/深度任务会先推进到方案大纲，不会直接进入主笔。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    axis: "",
    angle: "",
    ending: "",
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
    else if (["--axis", "--angle", "--ending"].includes(item)) {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
      args[item.slice(2)] = value;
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

function extractTaskInfo(workbench) {
  const info = {};
  const taskSection = extractSection(workbench, "任务信息", "一页状态");
  for (const line of taskSection.split("\n")) {
    const match = line.match(/^- ([^：]+)：(.*)$/);
    if (match) info[match[1].trim()] = match[2].trim();
  }
  return {
    topic: info["任务"] || "未命名任务",
    type: info["类型"] || "topic",
    mode: info["模式"] || "standard",
    platforms: info["平台"] || "视频号",
    audience: info["受众"] || "未指定",
  };
}

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function trimText(text, max = 120) {
  const cleaned = cleanInline(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}...`;
}

function shortSource(line, max = 130) {
  const parts = cleanInline(line)
    .split("｜")
    .map((part) => part.trim())
    .filter((part) => part && !/^https?:\/\//i.test(part) && !part.startsWith("用法："));
  return trimText(parts.join("｜"), max);
}

function pickBestComment(comments) {
  return (
    comments.find((item) => /追问|质疑|困惑|补充观点|内容需求/.test(item)) ||
    comments.find((item) => !/一般反馈/.test(item)) ||
    comments[0] ||
    ""
  );
}

function pickImportantTask(tasks) {
  return (
    tasks.find((item) => /补平台|聚合回溯|一手|原文|官方|A 类/.test(item)) ||
    tasks.find((item) => /P1/.test(item)) ||
    tasks[0] ||
    ""
  );
}

function extractLinesBetween(section, startLabel, endLabel) {
  const start = section.indexOf(startLabel);
  if (start === -1) return [];
  const after = section.slice(start + startLabel.length);
  const end = endLabel ? after.indexOf(endLabel) : -1;
  const body = end === -1 ? after : after.slice(0, end);
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.replace(/^- /, "").trim())
    .filter(Boolean);
}

function extractLabelLine(section, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`^- ${escaped}：(.+)$`, "m"));
  return cleanInline(match?.[1] || "");
}

function pickTopicSignals(text) {
  const signals = [];
  const checks = [
    ["ipo", "IPO"],
    ["上市", "上市"],
    ["估值", "估值"],
    ["散户", "散户"],
    ["接盘", "接盘"],
    ["被动", "被动资金"],
    ["指数", "指数规则"],
    ["starlink", "Starlink"],
    ["ai", "AI"],
    ["小红书", "小红书"],
    ["reddit", "Reddit"],
    ["youtube", "YouTube"],
  ];
  const lower = text.toLowerCase();
  for (const [needle, label] of checks) {
    if (lower.includes(needle.toLowerCase()) && !signals.includes(label)) signals.push(label);
  }
  return signals;
}

function isTechCritiqueLike(text) {
  return isTechProductCritique(text);
}

function isShortTextTask(task) {
  return /短图文|短文|判断清单|现场判断|判断流|short[-_\s]?text|shorttext/i.test(
    `${task.type || ""}\n${task.platforms || ""}\n${task.topic || ""}`,
  );
}

function isAutonomousVehicleCritiqueLike(text) {
  return /自动驾驶|无人驾驶|Robotaxi|robotaxi|Cybercab|cybercab|刹车踏板|方向盘|ADS|FMVSS|NHTSA|Zoox|安全员|接管|L4|AVs?/.test(
    text,
  );
}

function decideAxis(task, radarSection, overrides) {
  const corpus = `${task.topic}\n${radarSection}`;
  const lower = corpus.toLowerCase();
  const isIpo = lower.includes("ipo") || corpus.includes("上市");
  const isCritique = isTechCritiqueLike(corpus);
  const isAutonomousVehicle = isAutonomousVehicleCritiqueLike(corpus);
  const hasRetailRisk = /接盘|散户|被动|指数|退休账户|普通人|买单/.test(corpus);
  const hasPriceRisk = /估值|定价|价格|募资|高溢价/.test(corpus);

  let axis = "先把可引用事实和平台观点分开，再用用户最关心的问题切入。";
  let angle = "先说确定事实，再说争议和疑问，最后回到普通用户应该怎么看。";
  let ending = "可靠的内容不是把热闹讲得更热闹，而是把事实、观点和风险分清楚。";

  if (isIpo && hasRetailRisk) {
    axis = "这不是能不能买的问题，而是谁在承担未来价格的问题。";
    angle = "从普通人最关心的“能不能买”切入，转到“谁先买、谁后买、谁被规则推着买”。";
    ending = "伟大的公司可以让人兴奋，但公开市场最后一定会问：你是在买未来，还是在替别人兑现未来？";
  } else if (isIpo && hasPriceRisk) {
    axis = "IPO 的重点不是热闹，而是未来被提前卖到了什么价格。";
    angle = "先用 A 类事实锚定上市动作，再拆估值、定价和平台争议。";
    ending = "公司越伟大，越要看清价格；故事越大，越不能把信仰直接当收益。";
  } else if (isAutonomousVehicle) {
    axis = "真正的问题不是车上还有没有踏板，而是安全兜底能不能从人转到系统。";
    angle = "从取消刹车踏板的冲击切入，把监管放行翻译成产品责任和商业化账本。";
    ending = "真正的自动驾驶未来，不是车终于拿掉了方向盘和踏板，而是系统终于能承担一个人原本承担的责任。";
  } else if (isCritique) {
    axis = "真正的问题不是像不像未来，而是产品表达跑到了交付能力前面。";
    angle = "从真实不适感切入，把情绪翻译成产品错位，再用商业账本验证。";
    ending = "真正的未来，不是产品终于变得更像想象，而是它终于能接过一份真实工作。";
  } else if (/brief|商单|客户口径|客户最新版|客户必须|客户提供|客户素材|品牌传播/.test(corpus)) {
    axis = "先把客户必须说清楚，再找到用户真的愿意听的理由。";
    angle = "从客户目标退回用户问题，保留传播口径，但用真实场景接住。";
    ending = "好的商单不是替客户喊话，而是让用户觉得这件事和自己有关。";
  }

  return {
    axis: overrides.axis || axis,
    angle: overrides.angle || angle,
    ending: overrides.ending || ending,
  };
}

function buildEditorJudgment(task, radarSection, externalSection, overrides) {
  const hasEvidenceRadar = radarSection.includes("已导入情报雷达材料包");
  const hasExternalRadar = externalSection.includes("已导入雷达 2 外部发现");
  // 允许手动输入的A类事实（搜索获取或手动填写）
  const hasManualFacts = radarSection.includes("- A 类事实：") && radarSection.match(/- A 类事实：[\s\S]{20,}/);
  if (!hasEvidenceRadar && !hasExternalRadar && !hasManualFacts) {
    throw new Error("工作台还没有导入情报雷达材料包、雷达 2 外部发现或手动A类事实，不能自动锁主轴。");
  }

  const combined = `${radarSection}\n${externalSection}`;
  const gate = extractLabelLine(radarSection, "gate") || (hasExternalRadar ? "仅有雷达 2 外部发现；事实未核验。" : "未评级；关键事实仍需复核。");
  const primary = extractLinesBetween(radarSection, "- A 类事实：", "- B/C 类参考：").slice(0, 3);
  const references = extractLinesBetween(radarSection, "- B/C 类参考：", "- 评论/互动参考：").slice(0, 5);
  const comments = extractLinesBetween(radarSection, "- 评论/互动参考：", "- 仍需补采：").slice(0, 5);
  const tasks = extractLinesBetween(radarSection, "- 仍需补采：", "").slice(0, 5);
  const externalSignals = extractLinesBetween(externalSection, "- 弱信号/内容机会：", "- 工具/Provider缺口：").slice(0, 6);
  const externalVerification = extractLinesBetween(externalSection, "- 回流旧雷达核验：", "").slice(0, 5);
  const decision = decideAxis(task, combined, overrides);
  const critiqueMode = isTechCritiqueLike(`${task.topic}\n${combined}\n${decision.axis}\n${decision.angle}`);
  const shortTextMode = isShortTextTask(task);
  const signals = pickTopicSignals(`${task.topic}\n${combined}`).slice(0, 8);
  const importantComment = pickBestComment(comments);
  const importantTask = pickImportantTask(tasks) || externalVerification[0] || "";
  const must = [
    primary[0]
      ? `只把 A 类事实写成事实底稿：${shortSource(primary[0], 150)}`
      : hasExternalRadar
        ? "当前只有雷达 2 外部发现，不能写成确定事实；必须回流旧雷达或一手来源核验。"
        : "A 类事实不足时，只能写“据现有材料”，不能写成确定事实。",
    `说明情报 gate：${trimText(gate, 160)}`,
    importantTask ? `保留补采限制：${shortSource(importantTask, 150)}` : "正式发布前复核关键一手来源。",
  ];
  const best = [
    shortTextMode ? "短图文结构：现场开头 -> 共同焦虑 -> 6-10 个编号判断 -> 行动暗号。" : "",
    shortTextMode ? "每个编号段第一句先下判断，后面再补现场、事实边界、反差或商业解释。" : "",
    critiqueMode ? "科技产业批评结构：真实观感 -> 产品错位 -> 商业账本 -> 产业激励 -> 状态判断。" : "",
    critiqueMode ? "把“我不喜欢/警惕/不安”翻译成产品表达、能力边界和商业化问题。" : "",
    references[0] ? `把平台材料当作选题和语感参考：${shortSource(references[0], 140)}` : "用平台材料找用户问题，不把平台观点当事实。",
    importantComment ? `抓住评论区疑问：${trimText(importantComment, 140)}` : "补一个普通用户能理解的疑问作为开场入口。",
    externalSignals[0] ? `雷达 2 弱信号可转成角度：${shortSource(externalSignals[0], 150)}` : "",
    signals.length ? `重点信号：${signals.join("、")}` : "重点信号从事实、价格、用户疑问里找。",
  ].filter(Boolean);
  const cannot = [
    shortTextMode ? "不能写成短视频口播，不输出括号画面、第一镜头、分镜和素材缺口。" : "",
    shortTextMode ? "不能写成公众号长文，不使用摘要、小标题和完整论证腔。" : "",
    "不能把 B/C 类线索改写成官方结论。",
    "不能把雷达 2 的弱信号、平台脉搏或工具线索写成事实。",
    critiqueMode ? "不能只吐槽某家公司，必须落到产品路线、商业账本或行业激励机制。" : "",
    "不能写投资建议、确定收益或确定涨跌。",
    "不能忽略补采任务；如果正式发布，必须回到一手来源复核。",
  ].filter(Boolean);
  const directions = shortTextMode
    ? [
        "现场判断流版：从饭局、访谈、私信、出差或材料后劲切入，整理成 8 个判断。",
        "周期焦虑版：先写这一类人为什么焦虑，再用编号判断拆旧规则失效和新账本上桌。",
        "概念命名版：围绕一个新概念展开，如信任场、判断账本、中间地带或极轻组织。",
      ]
    : critiqueMode
    ? [
        "真实观感版：第一反应不是兴奋，而是警惕；再解释这种警惕来自产品预期和能力错位。",
        "产品错位版：表面问题是像不像人，真正问题是产品表达跑到了交付能力前面。",
        "商业账本版：从客户为什么不会为表演买单切入，讲效率、成本、稳定交付和 ROI。",
      ]
    : [
        `事实边界版：先讲能确定的事实，再讲哪些只能参考。`,
        externalSignals[0] ? `外部反差版：从雷达 2 发现的弱信号切入，但在正文里明确事实边界。` : `用户问题版：从评论区最朴素的疑问切入，解释为什么这件事和普通人有关。`,
        `价格/责任版：把故事、价格和谁承担风险拆开讲。`,
      ];

  return {
    ...decision,
    must,
    best,
    cannot,
    directions,
  };
}

function formatEditorSection(task, judgment) {
  return [
    `## 主编判断`,
    ``,
    `【基线】`,
    `- 用户真正要的是：把“${task.topic}”从材料堆变成一个能写、能审、能发布的内容主轴。`,
    ...judgment.must.map((item) => `- 必须说：${item}`),
    ...judgment.best.map((item) => `- 最好说：${item}`),
    ...judgment.cannot.map((item) => `- 不能说：${item}`),
    ``,
    `【主轴】`,
    `- 一句话主轴：${judgment.axis}`,
    `- 切入角度：${judgment.angle}`,
    `- 结尾判断：${judgment.ending}`,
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

function injectDirections(markdown, directions) {
  const section = extractSection(markdown, "主笔", markdown.includes("\n## 画面设计") ? "画面设计" : "审核");
  const current = section.match(/【方向候选】\s*([\s\S]*?)\n【终稿】/)?.[1]?.trim() || "";
  if (current.length > 20) return markdown;
  const replacement = [`【方向候选】`, ``, ...directions.map((item, index) => `${index + 1}. ${item}`), ``, `【终稿】`].join("\n");
  return markdown.replace(/【方向候选】\s*\n【终稿】/, replacement);
}

function updateOnePageStatus(markdown, judgment, outlineGateRequired = false) {
  if (outlineGateRequired) {
    return markdown
      .replace(/- 当前阶段：.*/, "- 当前阶段：主编已形成母命题，等待方案大纲")
      .replace(/- 下一步：.*/, "- 下一步：基于母命题、同题空位、事实边界和画面机会生成 2-3 个方向方案卡。")
      .replace(/- 最大风险：.*/, `- 最大风险：${judgment.cannot[0]}`)
      .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用");
  }
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：主编已锁主轴，等待主笔写稿")
    .replace(/- 下一步：.*/, "- 下一步：主笔根据主轴、A 类事实和评论线索写第一版终稿。")
    .replace(/- 最大风险：.*/, `- 最大风险：${judgment.cannot[0]}`)
    .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用");
}

function hasFinalAndReview(workbench) {
  const finalSection = workbench.match(/【终稿】[ \t]*\n([\s\S]*?)(?=\n## (?:画面设计|审核))/)?.[1]?.trim() || "";
  const reviewSection = workbench.match(/## 审核\s*([\s\S]*?)\n## 运营包装/)?.[1]?.trim() || "";
  return {
    hasFinal: finalSection.length > 80,
    hasReview: /能否交付：\s*(是|否|可以|不可以|通过|不通过)/.test(reviewSection),
  };
}

function lockAxis(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const task = extractTaskInfo(workbench);
  const hasExternalSection = workbench.includes("\n## 外部雷达");
  const hasOutlineSection = workbench.includes("\n## 方案大纲");
  const radarSection = extractSection(
    workbench,
    "情报雷达",
    hasExternalSection ? "外部雷达" : hasOutlineSection ? "方案大纲" : "主笔",
  );
  const externalSection = hasExternalSection
    ? extractSection(workbench, "外部雷达", hasOutlineSection ? "方案大纲" : "主笔")
    : "";
  const judgment = buildEditorJudgment(task, radarSection, externalSection, args);
  const editorSection = formatEditorSection(task, judgment);
  const replacedEditor = replaceSection(workbench, "主编判断", "情报雷达", editorSection);
  const outlineGateRequired = Boolean(status.outline_gate_required);
  const withDirections = outlineGateRequired ? replacedEditor : injectDirections(replacedEditor, judgment.directions);
  const currentState = hasFinalAndReview(workbench);
  const updatedWorkbench =
    status.publish_ready || currentState.hasFinal
      ? withDirections
      : updateOnePageStatus(withDirections, judgment, outlineGateRequired);
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage:
        status.publish_ready || currentState.hasFinal
          ? status.current_stage
          : outlineGateRequired
            ? "outline_pending"
            : "writer_pending",
      next_action:
        status.publish_ready || currentState.hasFinal
          ? status.next_action
          : outlineGateRequired
            ? "基于母命题、同题差异化空位、事实边界和画面机会生成 2-3 个方向方案卡。"
            : "主笔根据主编主轴、A 类事实和评论线索写第一版终稿。",
      ...(outlineGateRequired && !status.publish_ready && !currentState.hasFinal
        ? {
            outline_status: "not_started",
            outline_proposed: false,
            outline_selected: false,
            outline_revisit_required: false,
            director_prewrite_ready: false,
            creative_source: "",
            creative_brief_file: "",
            originality_audit_passed: false,
            writer_source: "",
            writer_input_file: "",
          }
        : {}),
      editor_axis: judgment.axis,
      editor_angle: judgment.angle,
      editor_ending: judgment.ending,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    axis: judgment.axis,
    angle: judgment.angle,
    ending: judgment.ending,
    must_count: judgment.must.length,
    best_count: judgment.best.length,
    cannot_count: judgment.cannot.length,
    direction_count: judgment.directions.length,
    editor_section: editorSection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}主编主轴：${result.axis}`);
  console.log(`切入角度：${result.angle}`);
  console.log(`结尾判断：${result.ending}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.editor_section);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = lockAxis(args);
  if (args.json) {
    const { editor_section, ...summary } = result;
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
