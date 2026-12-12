#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  analyzeScriptMetrics,
  extractFinalScript,
  resolveSpokenCharTarget,
  verifyLockedSegments,
} from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/draft.mjs [任务目录或 run_id] [选项]

常用选项:
  --direction 1|2|3        使用主笔方向候选，默认 2
  --input 文件             读取已经按风格宪法和编导前置共创的脚本正文
  --force                  已有终稿时允许覆盖
  --write                  写入 workbench.md 和 status.json；不加时只预览
  --json                   输出 JSON 摘要

说明:
  读取已选择的方案大纲、主编主轴、情报雷达和编导前置，生成第一版终稿。
  current 标准/深度任务未选择方案大纲时会被拦截。
  当任务类型或平台包含“短图文/判断清单/shorttext”时，生成现场判断流，不生成口播画面稿。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    direction: 2,
    input: "",
    force: false,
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
    else if (item === "--force") args.force = true;
    else if (item === "--input") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--input 需要一个脚本文件路径");
      args.input = value;
    }
    else if (item === "--direction") {
      const value = Number(rest.shift());
      if (![1, 2, 3].includes(value)) throw new Error("--direction 只能是 1、2 或 3");
      args.direction = value;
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

function trimText(text, max = 130) {
  const cleaned = cleanInline(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}...`;
}

function shortSource(line, max = 120) {
  const parts = cleanInline(line)
    .split("｜")
    .map((part) => part.trim())
    .filter((part) => part && !/^https?:\/\//i.test(part) && !part.startsWith("用法："));
  return trimText(parts.join("｜"), max);
}

function displaySource(line, max = 120) {
  const boring = new Set(["事实候选", "平台观点/用户反馈", "待核验信息", "线索/转述", "高", "中", "低"]);
  const parts = cleanInline(line)
    .split("｜")
    .map((part) => part.trim())
    .filter((part) => part && !/^https?:\/\//i.test(part) && !part.startsWith("用法："));
  const picked =
    [...parts]
      .reverse()
      .find((part) => !boring.has(part) && !/^P[012]$/.test(part) && !/^P[012]：/.test(part)) ||
    parts[0] ||
    "";
  return trimText(picked.replace(/^\[[^\]]+\]\s*/, ""), max);
}

function sentence(text) {
  const cleaned = cleanInline(text);
  if (!cleaned) return "";
  return /[。！？?]$/.test(cleaned) ? cleaned : `${cleaned}。`;
}

function extractLineValue(section, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`^- ${escaped}：(.+)$`, "m"));
  return cleanInline(match?.[1] || "");
}

function extractLinesBetween(section, startLabel, endLabel) {
  const start = section.indexOf(startLabel);
  if (start === -1) return [];
  const after = section.slice(start + startLabel.length);
  const end = endLabel ? after.indexOf(endLabel) : -1;
  const body = end === -1 ? after : after.slice(0, end);
  const lines = body.split("\n");
  const inline = (lines.shift() || "").trim();
  const items = inline ? inline.split(/；+/).map((item) => item.trim()).filter(Boolean) : [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("- ")) items.push(trimmed.replace(/^- /, "").trim());
  }
  return items.filter(Boolean);
}

function extractDirections(writerSection) {
  const match = writerSection.match(/【方向候选】\s*([\s\S]*?)\n【终稿】/);
  if (!match) return [];
  return match[1]
    .split("\n")
    .map((line) => line.trim())
    .map((line) => line.replace(/^\d+\.\s*/, ""))
    .filter(Boolean);
}

function existingFinal(workbench) {
  return extractFinalScript(workbench);
}

function extractDirector(section) {
  const director = {
    audienceFeeling: extractLineValue(section, "观众最终感受"),
    coreConflict: extractLineValue(section, "核心矛盾"),
    pictureContribution: extractLineValue(section, "画面比口播多说什么"),
    signatureScene: extractLineValue(section, "标志性场面"),
    recurringMotif: extractLineValue(section, "贯穿母题"),
    lastImage: extractLineValue(section, "最后一个画面"),
    evidenceEngine: extractLineValue(section, "核心证据发动机"),
    creativeRoute: extractLineValue(section, "主路线"),
    directorModel: extractLineValue(section, "导演模型"),
    visualProposition: extractLineValue(section, "可视命题"),
    visualAxis: extractLineValue(section, "画面母题") || extractLineValue(section, "视觉主轴"),
    emotionTone: extractLineValue(section, "情绪调性"),
    emotionArc: extractLineValue(section, "情绪曲线"),
    firstShot: extractLineValue(section, "第一镜头候选") || extractLineValue(section, "第一镜头"),
    evidenceChain: extractLineValue(section, "三层证据链"),
    syncStrategy: extractLineValue(section, "观点-画面同步"),
    writingConstraint: extractLineValue(section, "写作约束"),
    visualGrammar: extractLineValue(section, "视觉语法"),
    artWorld: extractLineValue(section, "美术世界"),
    performanceDirection: extractLineValue(section, "表演调度"),
    layoutStrategy: extractLineValue(section, "版式策略"),
    editRhythm: extractLineValue(section, "剪辑节拍"),
    editingArgument: extractLineValue(section, "剪辑论证"),
    realReaction: extractLineValue(section, "真人反应"),
    screenReadability: extractLineValue(section, "屏幕可读性"),
    soundDirection: extractLineValue(section, "声音策略"),
    soundMotif: extractLineValue(section, "声音母题"),
    endingHold: extractLineValue(section, "收尾停顿"),
    visualPayoff: extractLineValue(section, "视觉兑现"),
    midsectionPayoff: extractLineValue(section, "中段兑现"),
    bracketPolicy: extractLineValue(section, "对外括号策略"),
  };
  return Object.fromEntries(Object.entries(director).filter(([, value]) => value));
}

function chooseComment(comments) {
  return (
    comments.find((item) => /追问|质疑|困惑|补充观点|内容需求/.test(item)) ||
    comments.find((item) => !/一般反馈/.test(item)) ||
    comments[0] ||
    ""
  );
}

function chooseReference(references) {
  return (
    references.find((item) => /Reddit|小红书|知乎|抖音|B站|微博|YouTube|Hacker/.test(item)) ||
    references[0] ||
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

function displayTopicName(topic) {
  return (
    cleanInline(topic)
      .replace(/^AB\d+-[^-]+-/i, "")
      .replace(/^有前置编导-/g, "")
      .replace(/^无前置编导-/g, "")
      .replace(/\s*[vV]\d+\s*/g, "")
      .replace(/\s*情报包导入测试\s*/g, "")
      .replace(/\s*短图文测试\s*/g, "")
      .replace(/\s*短图文\s*/g, "")
      .replace(/\s*冒烟测试\s*/g, "")
      .replace(/\s*自主测试\s*/g, "")
      .replace(/\s*科技产业批评\s*/g, "")
      .replace(/\s*产业批评\s*/g, "")
      .replace(/\s*自动驾驶商业化批评\s*/g, "")
      .replace(/\s*商业化批评\s*/g, "")
      .replace(/\s*二轮实测\s*/g, "")
      .replace(/\s*测试\s*/g, "")
      .trim() || topic
  );
}

function cleanShotForScript(text) {
  return cleanInline(text)
    .replace(/^同一屏三格：/, "同一屏摆三格：")
    .replace(/^先用/, "先看")
    .replace(/^把旧入口放下，比如/, "先把")
    .replace(/。$/, "");
}

function hasDirector(director) {
  return Boolean(
    director &&
      (director.signatureScene || director.coreConflict || director.visualProposition || director.visualAxis || director.firstShot || director.syncStrategy),
  );
}

function directorOpening(context, fallback) {
  if (!hasDirector(context.director)) return fallback;
  const shot = cleanShotForScript(context.director.firstShot || context.director.visualAxis || "");
  const axis = cleanInline(context.axis || "");
  if (!shot) return fallback;
  const model = context.director.directorModel || "";
  const route = context.director.creativeRoute || "";
  let lead = "这期我先不讲大趋势，先把结果和现场摆出来。";
  if (/版本考古/.test(model)) lead = "科技公司最诚实的一句话，往往不在发布会，在更新记录里。";
  else if (/可玩实验/.test(model)) lead = "这期我先不讲这个工具有多强，先把我做出来的结果摆给你看。";
  else if (/物件纪录/.test(model)) lead = "这期我先不讲参数。我先把这个东西真正拿到手里，看看它解决了什么。";
  else if (/关系情境/.test(model)) lead = "这期我先不讲产品。我先让你看一场真实的争论，看看问题到底卡在谁身上。";
  else if (/个人宣言/.test(model)) lead = "这件事已经发生了。我先把那个不可逆的动作给你看。";
  else if (/批判对照/.test(model)) lead = "看完这组材料，我第一反应不是兴奋，而是警惕。";
  else if (/行动实证/.test(route)) lead = "这期我不先讲它有多少功能。我先真的做一件事，看结果会不会发生。";
  else if (/人物纪录/.test(route)) lead = "这期我不先讲产品。我先跟着一个真实的人，看他的选择到底怎么变。";
  else if (/观念场面/.test(route)) lead = "这期我先把这层关系摆到画面里。等证据一条条进来，你会看见谁的位置变了。";
  return [
    lead,
    ``,
    axis ? `因为这条片子真正要讲的，不是一个功能更新，而是：${sentence(axis)}` : fallback,
  ].join("\n");
}

function directorBridge(context) {
  if (!hasDirector(context.director)) return "";
  if (/版本考古/.test(context.director.directorModel || "")) {
    return [
      "我先把兴奋和嘲讽都放到一边，只看这行更新到底改掉了什么。",
      "接下来每确认一条事实，我只移动一张卡：产品退出、能力保留、原因未知，三件事不能混在一起。",
    ].join("\n\n");
  }
  let tone = "";
  if (context.director.emotionTone) {
    if (/冷静但有压迫感|入口正在悄悄换位/.test(context.director.emotionTone)) {
      tone = "这个画面不热闹，甚至有点冷。因为你会发现，入口不是突然爆炸式改变的，它是在屏幕上悄悄换位的。";
    } else if (/先热闹后冷静/.test(context.director.emotionTone)) {
      tone = "先看热闹，再把声音关小。真正值得看的，往往藏在热闹背后的结构里。";
    } else if (/账本感|冷静/.test(context.director.emotionTone)) {
      tone = "这件事不能只看热闹，要摊开一张账本，看谁得到了效率，谁失去了入口。";
    } else {
      tone = `这个画面的情绪应该是${context.director.emotionTone}`;
    }
  }
  let sync = "";
  if (context.director.syncStrategy) {
    if (/传统搜索要点开网页/.test(context.director.syncStrategy)) {
      sync = "所以接下来我不先讲概念，先看入口是怎么换位的。";
    } else {
      sync = "接下来每一层判断，都要回到一个看得见的证据。";
    }
  }
  const model = context.director.directorModel || "";
  const route = context.director.creativeRoute || "";
  let modelBridge = "";
  if (/可玩实验/.test(model)) modelBridge = "每一段解释后面，我都要让你看到一次选择、结果或者真人反应。";
  else if (/物件纪录/.test(model)) modelBridge = "接下来每讲一个价值，我只看一个细节，再回到它真实被使用的地方。";
  else if (/关系情境/.test(model)) modelBridge = "接下来每个功能都得回答一个具体的人为什么担心、为什么改主意。";
  else if (/个人宣言/.test(model)) modelBridge = "接下来每个判断，我都先拿自己的真实经历和代价来证明。";
  let creativeBridge = "";
  if (/行动实证/.test(route)) creativeBridge = "这条片不靠演示功能推进，每解释一层，都得出现一个真实动作、结果或者代价。";
  else if (/人物纪录/.test(route)) creativeBridge = "真正的主线不是屏幕，是这个人为什么犹豫、为什么改主意、最后愿不愿意行动。";
  else if (/观念场面/.test(route)) creativeBridge = "画面不会替旁白复读名词，它会先把关系摆出来，再让证据改变这层关系。";
  return [tone, sync, creativeBridge || modelBridge].filter(Boolean).join("\n\n");
}

function visualNoteForParagraph(paragraph, index, context, total) {
  const director = context.director || {};
  const firstShot = cleanShotForScript(director.firstShot || director.signatureScene || director.visualAxis || "");
  const axis = cleanInline(context.axis || "");
  const topicName = displayTopicName(context.topic);
  const model = director.directorModel || "";

  if (index === 0 && firstShot) return firstShot;
  if (index === 0) return `开场用一个真实屏幕动作或桌面道具进入：先让观众看到“${topicName}”对应的冲突，而不是先上行业大词。`;

  if (index >= total - 2 || /真正的|下一回合|结尾|判断|未来/.test(paragraph)) {
    if (director.lastImage) return cleanShotForScript(director.lastImage);
    if (/可玩实验/.test(model)) return "回到参与者的最终选择或结果，保留一句真实反应，稳定停留 6-10 秒收住判断。";
    if (/物件纪录/.test(model)) return "回到核心物件进入真实工作现场的动作，稳定停留 6-10 秒，不用 Logo 或海报结束。";
    if (/关系情境/.test(model)) return "回到关系变化后的安静动作或表情，稳定停留 6-10 秒，不再补新功能。";
    if (/个人宣言/.test(model)) return "回到不可逆动作完成后的潘越飞或真实旧场景，给最后一句留出 6-10 秒呼吸。";
    if (isInterfaceShiftLike(`${context.topic}\n${context.axis}`)) {
      return "回到开场同一屏画面，把网页从主画面压到来源层，稳定停留 6-10 秒收住判断。";
    }
    return "回到开场的人、物件或动作，前后对照一次，稳定停留 6-10 秒收住最后判断。";
  }
  if (/可玩实验/.test(model) && /选择|结果|代价|实验|游戏|测试|挑战/.test(paragraph)) {
    return "先给选择题、计分或结果卡，再切参与者选择前后的真实反应；不要连续两段只讲产品。";
  }
  if (/物件纪录/.test(model) && /功能|设计|安全|价值|保护|细节/.test(paragraph)) {
    return "核心物件从全貌切到一个细节，再切真实使用现场；这个细节只证明这一段的一个价值。";
  }
  if (/关系情境/.test(model) && /担心|争论|选择|功能|数据|问题/.test(paragraph)) {
    return "按“人物提出问题 -> 屏幕只显示一个答案 -> 回到人物反应”完成一轮，不连续堆 UI。";
  }
  if (/个人宣言/.test(model) && /过去|曾经|离开|代价|员工|公司|名字|品牌/.test(paragraph)) {
    return "优先上真实旧照片、旧视频、账号或办公室变化；留 2-4 秒让人物和现场自己说话。";
  }
  if (/版本考古/.test(model) && /原因|不知道|没有解释|未说明|不能推断|留白/.test(paragraph)) {
    return "桌面留出一格写‘停用原因’，不填答案；潘越飞的手停住，只盖一枚‘官方未说明’状态章。";
  }
  if (/版本考古/.test(model) && /产品|技术|能力|退出|留下|保留|零件/.test(paragraph)) {
    return "更新纸带第二次横穿旧发布主图；产品名牌移入‘退出’，官方明确保留的能力卡留在‘继续使用’，一声扫描确认。";
  }
  if (/版本考古/.test(model) && /没有删掉|旧稿|原来的承诺|更新压在/.test(paragraph)) {
    return "镜头从页顶更新慢慢拉远，直到原始标题、旧承诺和新更新同时留在同一张长页里；不切第二张截图。";
  }
  if (/版本考古/.test(model) && /发布|更新|官方|日期|测试|202\d|万台/.test(paragraph)) {
    return "同一官方页面按原始发布日期和更新时间分层放大；一屏只看一条原文或一个数字，日期章落下后再翻下一层。";
  }
  if (/账本|买单|效率|成本|决策成本|点击率|发布者|转化|复访|ROI|回本/.test(paragraph)) {
    if (director.evidenceEngine) return cleanShotForScript(director.evidenceEngine);
    return `画一张简单商业账本：用户侧是少跳转、少比较、少决策；发布者侧是点击、转化、复访机会被重新分配。`;
  }
  if (/事实|确认|官方|OpenAI|Google|Perplexity|Atlas|Comet|来源|边界/.test(paragraph)) {
    return `官网、公告或来源截图依次上屏，角标只保留机构名和日期；第三方研究用“趋势参考”标注，避免写成确定因果。`;
  }
  if (/表面上|真正的问题|不是.+而是|翻译成/.test(paragraph)) {
    if (director.recurringMotif) return cleanShotForScript(director.recurringMotif);
    return `做一张“表面问题 / 真正问题”分屏卡片：左侧放产品或事件表象，右侧放“${axis || "关系变化"}”。`;
  }
  if (/过去|搜索引擎|AI 浏览器|网页|入口|答案|下一步/.test(paragraph)) {
    return `屏幕录制对照：传统搜索需要点进网页、来回比较；AI 入口先给答案，再把网页退到来源和素材位置。`;
  }
  if (/Google|OpenAI|Perplexity|玩家|接管|关系|产业|平台/.test(paragraph)) {
    return `用三张角色卡做入口迁移图：搜索框、AI 答案框、代理任务队列，箭头指向“谁接管下一步动作”。`;
  }
  if (director.midsectionPayoff) return cleanShotForScript(director.midsectionPayoff);
  return `对应段落用真实动作、结果、人物反应或可核验证据推进；画面不能只复述口播。`;
}

function visualNotePriority(paragraph, index, total) {
  if (index === 0) return 100;
  if (index >= total - 1) return 95;
  if (/事实|确认|官方|OpenAI|Google|Perplexity|Atlas|Comet|来源/.test(paragraph)) return 85;
  if (/更新记录|停用原因|产品退出|能力保留|官方未说明|版本/.test(paragraph)) return 88;
  if (/表面上|真正的问题|不是.+而是|翻译成/.test(paragraph)) return 80;
  if (/账本|买单|效率|成本|决策成本|点击率|发布者|转化|复访|ROI|回本/.test(paragraph)) return 78;
  if (/我真正警惕|内容生产者|内容行业|优化/.test(paragraph)) return 72;
  if (/过去的搜索引擎|AI 浏览器想做的|浏览器在用户面前的位置/.test(paragraph)) return 68;
  if (/Google|OpenAI|Perplexity|玩家|接管|关系|产业|平台/.test(paragraph)) return 60;
  return 0;
}

function targetVisualNoteCount(paragraphCount) {
  if (paragraphCount <= 6) return Math.max(2, Math.min(3, paragraphCount));
  if (paragraphCount <= 10) return 4;
  if (paragraphCount <= 14) return 5;
  return 6;
}

function selectVisualNoteIndexes(paragraphs) {
  const target = targetVisualNoteCount(paragraphs.length);
  if (!paragraphs.length) return new Set();
  const candidates = paragraphs
    .map((paragraph, index) => ({ index, priority: visualNotePriority(paragraph, index, paragraphs.length) }))
    .filter((item) => item.priority > 0)
    .sort((a, b) => b.priority - a.priority || a.index - b.index);
  const selected = [0];
  if (paragraphs.length > 1) selected.push(paragraphs.length - 1);
  for (const item of candidates) {
    if (selected.includes(item.index)) continue;
    const tooClose = selected.some((index) => Math.abs(index - item.index) <= 1 && item.priority < 90);
    if (!tooClose) selected.push(item.index);
    if (selected.length >= target) break;
  }
  return new Set(selected.sort((a, b) => a - b));
}

function formatScriptWithInlineVisuals(script, context) {
  if (/（[^）]+）/.test(script)) return script;
  const paragraphs = script
    .split(/\n{2,}/)
    .map((item) => item.trim())
    .filter(Boolean);
  const selected = selectVisualNoteIndexes(paragraphs);
  return paragraphs
    .map((paragraph, index) => {
      if (!selected.has(index)) return paragraph;
      const note = visualNoteForParagraph(paragraph, index, context, paragraphs.length);
      return `${paragraph}\n（${note}）`;
    })
    .join("\n\n");
}

function isTechCritiqueLike(text) {
  const techDomain = /机器人|人形|AI硬件|AI 眼镜|AI眼镜|智能汽车|自动驾驶|超级\s*App|AI影视|消费科技|产品发布|发布会|拟人|商业化|量产|ROI|回本|交付/.test(text);
  const critiqueSignal = /科技产业批评|产业批评|批评|吐槽|恐怖谷|不像人|像不像|太着急|不安|警惕|不喜欢|不对劲|产品错位|展示性|生产性|接近发布会|不是震撼|不是兴奋/.test(text);
  return techDomain && critiqueSignal;
}

function isInterfaceShiftLike(text) {
  return /AI\s*浏览器|AI浏览器|浏览器|网页|搜索框|AI\s*Mode|Atlas|Comet|入口|搜索|答案框|代理任务|素材层/.test(text);
}

function isShortTextTask(task) {
  return /短图文|短文|判断清单|现场判断|判断流|short[-_\s]?text|shorttext/i.test(
    `${task.type || ""}\n${task.mode || ""}\n${task.platforms || ""}\n${task.topic || ""}`,
  );
}

function sourceForScript(line, max = 140) {
  const source = displaySource(line, max);
  const cleanedSource = source.replace(/^主张：/, "");
  if (/OpenAI.*Atlas/i.test(cleanedSource)) return "OpenAI 已经把 ChatGPT Atlas 做成以 ChatGPT 为核心的浏览器";
  if (/Google.*Search I\/O 2026|Google Search I\/O 2026/i.test(source)) {
    return "Google 在 I/O 2026 把搜索框继续推向 AI 驱动的问答和代理入口";
  }
  if (/Perplexity.*Comet/i.test(cleanedSource)) {
    return "Perplexity 的 Comet 也把浏览器定义成能帮你处理收件箱、购物和研究任务的个人助手";
  }
  if (/Ahrefs.*AI Overview.*CTR.*58/i.test(cleanedSource)) {
    return "Ahrefs 的研究提示，AI Overview 出现时，排名靠前页面的点击率可能承压";
  }
  if (/arXiv.*AIO/i.test(cleanedSource)) return "AIO 相关研究也在讨论单一答案对发布者的影响";
  return cleanedSource.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, year, month, day) => `${year} 年 ${Number(month)} 月 ${Number(day)} 日`);
}

function uniqueItems(items) {
  return [...new Set(items.map((item) => cleanInline(item)).filter(Boolean))];
}

function factSentences(context, limit = 3) {
  const facts = uniqueItems((context.primaryFacts?.length ? context.primaryFacts : [context.primaryFact]).map((item) => sourceForScript(item)));
  return facts.slice(0, limit);
}

function cautionLine(context) {
  if (/谨慎可用/.test(context.gate || "")) {
    return "但这里要留一个事实边界：官方产品事实可以用，第三方点击率研究和平台讨论只能当趋势参考，不能写成绝对因果。";
  }
  if (/阻塞/.test(context.gate || "")) {
    return "但这里的事实链还不够稳，正式发布前必须回到一手来源复核。";
  }
  return "这里也要留一个边界：能确认的事实归事实，平台观点和传播情绪只能帮助我们理解问题，不能直接当结论。";
}

function buildDocumentForensicsDraft(context) {
  const topicName = displayTopicName(context.topic);
  const subject = (topicName.match(/[A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*)*/) || [topicName.split(/[：:]/)[0]])[0].trim();
  const company = topicName.match(/^(.+?)(?:停用|下线|撤回|终止)/)?.[1]?.trim() || "";
  const officialPage = company ? `${company}介绍 ${subject} 的官方页面` : `一份介绍 ${subject} 的官方材料`;
  const facts = factSentences(context, 8);
  const launchFact = facts.find((item) => /发布|推出|宣布/.test(item)) || facts[0] || "";
  const capabilityFact = facts.find((item) => /机械臂|工位|拣选|上架|整合|能力/.test(item)) || facts[1] || "";
  const testFact = facts.find((item) => /测试|75%|生产/.test(item)) || facts[2] || "";
  const updateFact = facts.find((item) => /不再|停用|下线|撤回|终止/.test(item)) || facts[3] || "";
  const scaleFact = facts.find((item) => /万台|百万|规模|机器人运行/.test(item)) || facts[4] || "";
  const launchLine = /^\d{4} 年.+发布$/.test(launchFact)
    ? `${launchFact.replace(/\s*发布$/, "")}，官方发布了 ${subject}`
    : launchFact;
  const updateLine = updateFact.replace(/日\s+(?=\S)/, "日，");

  return [
    `科技公司最诚实的一句话，往往不在发布会，在更新记录里。`,
    `我在${officialPage}顶部，看见了一行后来补上的话：${sentence(updateLine || "这个项目已经不再用于运营，但相关底层技术仍会被继续使用")}`,
    `它很短，甚至像一条不会有人认真看的页眉。可它把整篇发布稿，翻了个面。`,
    `因为就在不久前，这个故事还是另一种写法。${sentence(launchLine)}${sentence(capabilityFact)}${sentence(testFact)}`,
    `如果只看当时的页面，这不是一台放在舞台上表演的概念机，而是一套已经被放进真实生产环境、准备继续扩展的系统。`,
    `现在，把产品名牌从那张工位上摘下来。这里最容易犯两个错。`,
    `第一个错，是立刻宣布它“失败了”。官方没有解释为什么停用。是成本、稳定性、部署复杂度，还是路线调整？不知道。没有证据的地方，我宁愿让它空着。`,
    `第二个错，是因为官方说底层技术还会继续，就假装什么都没发生。也不对。产品退出运营，是一个明确的结果；底层技术继续被使用，是另一个明确的结果。两句话必须同时成立。`,
    `我觉得，这恰恰是这条消息最有价值的地方。很多科技叙事喜欢把“产品”和“能力”绑在一起：产品一旦被停，就像技术也被判了死刑；产品只要还在，就好像路线已经被证明。真实产业不是这么运转的。`,
    `产品是一种阶段性的组合。它把机械、算法、流程、场地和成本装进同一个名字里，接受真实工作的验收。名字可以退出，里面被验证过的能力可以拆下来，进入下一套系统。`,
    scaleFact ? `更关键的是，${sentence(scaleFact)}这意味着 Amazon 不是没有机器人经验，也不是缺少部署规模。恰恰因为它有足够大的真实网络，一套系统能不能进入运营，才不会只由演示效果决定。` : `更关键的是，这不是一次没有真实场景的纸面试验。运营网络越大，一套系统能不能留下，就越不能只由演示效果决定。`,
    `发布会奖励的是被看见，仓库奖励的是不出错。客户真正计算的，是吞吐、空间、稳定性、维护和长期回报。任何一项算不过来，再漂亮的原型也没有资格一直占着工位。`,
    `所以，我不觉得停掉一个项目天然值得赞美。试错如果没有留下能力、数据和组织经验，那就只是昂贵的弯路。真正值得看的是，一家公司有没有能力承认产品没有继续，同时把可以复用的东西留下。`,
    `这也是为什么，我反而很在意官方没有删掉那篇旧稿。原来的承诺还在，后来的更新压在最上面。你能同时看到它当时相信什么，也能看到现实最后改掉了什么。`,
    `很多公司会发布未来。更少的公司，会公开给未来写变更记录。`,
    `所以我真正看重的，是${sentence(context.axis)}`,
    `${sentence(context.ending)}`,
  ].join("\n\n");
}

function buildInterfaceShiftDraft(context) {
  const topicName = displayTopicName(context.topic);
  const facts = factSentences(context, 3);
  const reference = context.reference ? sourceForScript(context.reference, 135) : "";
  const opening = directorOpening(
    context,
    [
      `这期我想从一个很小的屏幕动作讲起。`,
      ``,
      `你打开搜索框，本来是要去找一个网页。`,
      `但现在，答案先出来了，网页反而退到了后面。`,
      ``,
      `这就是${sentence(context.axis)}`,
    ].join("\n"),
  );
  const bridge = directorBridge(context);

  return [
    opening,
    bridge ? `\n${bridge}` : ``,
    ``,
    `现在能确认的变化并不孤立。${facts.length ? facts.map(sentence).join("") : `${topicName} 已经进入 AI 入口竞争。`}`,
    ``,
    cautionLine(context),
    ``,
    `把这些放在一起看，表面上，这是浏览器和搜索框的一次 AI 升级。`,
    `真正的问题是，入口开始从“你去找网页”，变成“AI 先替你处理网页”。`,
    ``,
    `过去的搜索引擎，是把你送到网页。你点进去、比较、判断、再决定下一步。`,
    `AI 浏览器想做的，是先把网页读完，把答案、摘要甚至下一步动作端到你面前。`,
    ``,
    `这里真正变掉的，不只是浏览器的功能，而是浏览器在用户面前的位置。过去浏览器像一个容器，负责把网页装进来；现在 AI 浏览器更像一个前台，先替你理解问题，再决定哪些网页还有必要出现。`,
    ``,
    `这个变化看起来很方便，但它改的是互联网最底层的一张账本。`,
    `用户不会因为一个浏览器更会总结就长期换入口。用户只会为更少跳转、更少比较、更少决策成本买单。`,
    ``,
    reference
      ? `${sentence(reference)}这个数字不能直接写成因果结论，但它提示了账本的另一面：当答案挡在网页前面，发布者失去的可能不只是一枚点击，而是一次被用户记住、被转化、被复访的机会。`
      : `对发布者来说，账本另一面也很现实：当答案挡在网页前面，网页就可能从目的地，退成一层被读取、被压缩、被引用的素材。`,
    ``,
    `内容行业过去一直在研究怎么写标题、怎么做 SEO、怎么让用户点进来。可是如果新的入口默认先给答案，内容生产者要面对的就不只是流量减少，而是自己的内容会不会被用户直接感知到。`,
    ``,
    `所以这不是“浏览器会不会更聪明”的问题。`,
    `这是 Google、OpenAI、Perplexity 这些入口玩家，谁离用户的问题更近，谁就更有机会接管用户下一步动作的问题。`,
    ``,
    `我真正警惕的是，很多内容生产者还在优化“怎么让网页被点开”，但新的入口已经开始优化“怎么让用户不用点开网页”。`,
    ``,
    `真正的入口变化，不是页面打开得更快，而是用户的问题还没落到网页上，就已经被 AI 接走了。`,
    ``,
    sentence(context.ending),
  ].join("\n");
}

function buildTechCritiqueDraft(context) {
  const topicName = displayTopicName(context.topic);
  const facts = factSentences(context, 3);
  const comment = context.comment ? trimText(context.comment, 120) : "";

  const opening = directorOpening(context, `看完${topicName}这组材料，我第一反应不是兴奋，而是警惕。`);
  const bridge = directorBridge(context);

  return [
    opening,
    ``,
    `因为它让我看到一个更大的问题：今天很多科技产品，不是在接近未来，而是在接近发布会。`,
    bridge ? `\n${bridge}` : ``,
    ``,
    `能确认的事实先放在这里。${facts.length ? facts.map(sentence).join("") : "这组材料已经足够支撑产品路线讨论。"}${cautionLine(context)}`,
    comment
      ? `\n\n用户侧真正值得看的，不是情绪本身，而是这种疑问：${comment}。它说明普通人已经感到不对劲。`
      : ``,
    ``,
    `我觉得，表面问题不是这个产品够不够酷，也不是它像不像一个更先进的未来。${sentence(context.axis)}`,
    ``,
    `很多时候，所谓不适感不是原因，而是结果。真正的原因，是预期和能力之间出现了错位：产品表达跑到了交付能力前面，外观、叙事和舞台表达先到了未来，但稳定性、交付能力和真实工作流还留在现在。`,
    ``,
    `短视频里最容易拍出来的，是它看起来多像未来；但客户现场真正难拍出来的，是它能不能连续完成一份重复、枯燥、但必须稳定的工作。一个产品如果只能在舞台上被理解，却很难在业务现场被复用，它的问题就不只是体验，而是商业化路径。`,
    ``,
    `这就要回到商业账本。客户不会因为一个产品会表演、会微笑、会说几句漂亮话就下单。客户只会为效率提升、成本下降、稳定交付、可复用流程和 ROI 买单。`,
    ``,
    `说白了，这类产品真正要证明的，不是“我像不像未来”，而是“我能不能回本”。`,
    ``,
    `而且这张账本不是一次采购就结束。真正的客户会继续问：维护成本高不高，异常情况谁负责，能不能规模化部署，出了问题有没有人兜底。只要这些问题没有回答清楚，发布会上的先进感就很难变成复购。`,
    ``,
    `为什么行业还会往这个方向走？因为资本市场喜欢看得懂的故事，媒体喜欢拍得出来的画面，观众喜欢一分钟就能理解的未来感。于是，行业开始奖励那些最容易展示的东西。`,
    ``,
    `但展示性不等于生产性。发布会上的震撼，不能自动变成客户现场的复购；一段漂亮演示，也不能替代真实环境里的稳定交付。`,
    ``,
    `所以我不是反对科技产品更像人、更有情绪、更有表现力。我反对的是，在真实能力还没有成立之前，过早把它包装成未来。`,
    ``,
    `${sentence(context.ending)}`,
  ].join("\n");
}

function buildBusinessCommentaryDraft(context) {
  const topicName = displayTopicName(context.topic);
  const facts = factSentences(context, 2);
  const comment = context.comment ? trimText(context.comment, 120) : "";
  const reference = context.reference ? sourceForScript(context.reference, 130) : "";
  const opening = directorOpening(
    context,
    [
      `${topicName}这件事，我不想先从行业趋势讲。`,
      ``,
      `先看一个具体变化：${sentence(context.angle || context.axis)}`,
      ``,
      `因为这件事真正值得讲的，不是又多了一个新功能，而是${sentence(context.axis)}`,
    ].join("\n"),
  );
  const bridge = directorBridge(context);

  return [
    opening,
    bridge ? `\n${bridge}` : ``,
    ``,
    `先把能确认的东西放稳。${facts.length ? facts.map(sentence).join("") : "目前能写进正文的确定事实还需要继续补齐。"}`,
    ``,
    cautionLine(context),
    ``,
    `接下来要把它翻译成一个产品问题。表面上，我们看到的是一个事件、一个产品动作，或者一个平台变化。`,
    `真正的问题是，它到底改变了用户、客户、平台和内容生产者之间的哪一层关系。`,
    ``,
    `如果这个变化只停留在功能层，它很快会被下一个功能盖过去；但如果它改变的是关系，影响就会长得多。因为关系一旦变了，预算、流量、组织流程和用户习惯都会跟着重新分配。`,
    ``,
    comment
      ? `用户侧的疑问也值得保留：${comment}。这不是事实结论，但它能告诉我们，普通人真正卡住的地方在哪里。`
      : `所以不要急着给结论，先看它改变了谁的选择、谁的成本、谁的风险。`,
    ``,
    `商业账本要摊开看。用户不会因为一个概念更热就买单，客户也不会因为叙事更大就下单。真正能让人改变选择的，通常是效率提高、成本下降、风险减少，或者原来很麻烦的一步被省掉了。`,
    ``,
    `这也是我判断科技产品时很看重的一点：它有没有把一件原来很贵、很慢、很依赖人的事，变成更便宜、更快、更稳定的流程。如果没有，这个产品再会讲故事，也只是短期热闹。`,
    ``,
    reference
      ? `这也是为什么${sentence(reference)}它可以帮助我们理解趋势，但不能替代一手事实。`
      : `如果这张账本算不清，再热闹的发布和再漂亮的包装，都会很快退回到噪音里。`,
    ``,
    `所以这条内容最后要讲的不是“发生了什么”，而是“谁的位置变了”。`,
    `当一个入口、一个工具、一个平台开始替用户完成下一步动作，产业关系就已经变了。`,
    ``,
    sentence(context.ending),
  ].join("\n");
}

function buildShortTextDraft(context) {
  const topicName = displayTopicName(context.topic);
  const facts = factSentences(context, 2);
  const reference = context.reference ? sourceForScript(context.reference, 120) : "";
  const comment = context.comment ? trimText(context.comment, 120) : "";
  const publicComment = comment
    .replace(/^(追问|质疑\/困惑|补充观点|认同|一般反馈)｜[^：:]+[：:]/, "")
    .replace(/^(追问|质疑\/困惑|补充观点|认同|一般反馈)｜/, "")
    .trim();
  const title = `${topicName}，我现在最想说的 8 个判断`;
  const factLine = facts.length
    ? `能确认的事实先放在桌上：${facts.map(sentence).join("")}`
    : `如果事实还没钉牢，就不要急着把情绪写成结论。`;
  const boundary = /谨慎可用|阻塞/.test(context.gate || "")
    ? `这里有一条边界：能确认的事实归事实，平台情绪和二手转述只能当路标，不能当地图。`
    : `事实是地板，不是天花板。没有地板，判断再漂亮也是飘着的。`;
  const scene = /饭|深圳|北京|访谈|私信|出差|现场|朋友|创业者|客户|录音|发完|杀死|锌财经/.test(context.topic)
    ? `这段时间围绕${topicName}，我被反复追问同一个问题。`
    : `看完${topicName}这组材料，我最大的感受不是热闹，而是后劲。`;

  return [
    `# ${title}`,
    ``,
    scene,
    ``,
    `表面上，大家问的是一个具体选题。`,
    ``,
    `真正被戳中的，是这一轮周期里很多人的共同焦虑：旧方法还在，旧确定性没了；新工具很猛，新账本还没算清。`,
    ``,
    `我把它整理成 8 个判断。`,
    ``,
    `---`,
    ``,
    `1`,
    ``,
    `${sentence(context.axis)}`,
    ``,
    `这句话别当成观点，先当成一张桌子。后面所有事实、情绪、争议和机会，都要放到这张桌子上重新摆。`,
    ``,
    `很多人看内容，只想知道发生了什么。真正要命的是，发生之后，谁的位置变了。`,
    ``,
    `---`,
    ``,
    `2`,
    ``,
    `事实不是用来装门面的。`,
    ``,
    factLine,
    ``,
    boundary,
    ``,
    `今天最危险的内容，不是判断锋利，而是拿不稳的事实配上很重的情绪。`,
    ``,
    `---`,
    ``,
    `3`,
    ``,
    `旧世界不是突然坏掉的。`,
    ``,
    `它是一点点变得不划算。`,
    ``,
    `过去很多人靠规模、流程、关系和信息差活着。今天这些东西还在，但都开始变贵，变慢，变钝。`,
    ``,
    `一个模式真正失效，不是没人做了，而是继续做的人越来越累，利润越来越薄，尊严越来越少。`,
    ``,
    `---`,
    ``,
    `4`,
    ``,
    `中间地带正在塌。`,
    ``,
    `要么你有极致效率，能用 AI、工具和流程把基础劳动压到最低。要么你有极致独特，能给出真人、真体验、真判断和真审美。`,
    ``,
    `卡在中间最难受。既没有机器的速度，也没有人的灵气。`,
    ``,
    `AI 不负责毁灭创造力。AI 只负责让平庸变得不值钱。`,
    ``,
    `---`,
    ``,
    `5`,
    ``,
    `流量不是资产，信任才是。`,
    ``,
    comment
      ? `很多讨论里真正有价值的，不是情绪本身，而是这个疑问：${publicComment || comment}。它说明人们已经在重新计算信任。`
      : `播放、阅读、点赞，都只是入口数据。真正能变成钱的，是关键的人在关键时刻愿不愿意相信你。`,
    ``,
    `流量场决定你被多少人看见。舆论场决定别人怎么看你。信任场才决定别人愿不愿意把钱、机会和时间交给你。`,
    ``,
    `所以别把热闹误认成资产。热闹散得最快。`,
    ``,
    `---`,
    ``,
    `6`,
    ``,
    `真正的商业判断，最后都要回到账本。`,
    ``,
    `谁更省钱，谁更省时间，谁更稳定，谁能复购，谁能规模化，谁承担后果。`,
    ``,
    reference
      ? `${sentence(reference)}这种材料可以提示方向，但不能替代账本。`
      : `没有账本的趋势判断，最后都会变成口号。`,
    ``,
    `老板不怕你有情绪，怕的是情绪不能交差。市场不怕你有态度，怕的是态度没有结果。`,
    ``,
    `---`,
    ``,
    `7`,
    ``,
    `内容不是把观点讲完整，而是把判断打进去。`,
    ``,
    `短视频要可拍，公众号要完整，短图文要能截图、能转述、能让人读完以后心里一沉。`,
    ``,
    `它不追求把所有论据讲完。它追求让读者突然意识到：原来我焦虑的不是一个事件，是我赖以生存的那套东西正在失灵。`,
    ``,
    `这就是短图文和长文最大的区别。长文负责解释，短图文负责命名。`,
    ``,
    `---`,
    ``,
    `8`,
    ``,
    `${sentence(context.ending)}`,
    ``,
    `听懂不用掌声。`,
    ``,
    `把旧问题放下，把新账本摊开，悄悄去干。`,
  ].join("\n");
}

function buildDraft(context) {
  if (context.shortText) return buildShortTextDraft(context);

  const isIpo = /ipo|上市/i.test(`${context.topic} ${context.axis} ${context.references.join(" ")}`);
  const isCritique = isTechCritiqueLike(`${context.topic}\n${context.axis}\n${context.angle}\n${context.direction}\n${context.references.join("\n")}`);
  const isInterfaceShift = isInterfaceShiftLike(
    `${context.topic}\n${context.axis}\n${context.angle}\n${context.direction}\n${context.references.join("\n")}`,
  );
  const isDocumentForensics = /版本考古/.test(context.director?.directorModel || "") || /官方.{0,8}(更新|修订|更正)|不再.{0,8}(使用|运营)|停用|下线|撤回/.test(`${context.topic}\n${context.axis}\n${context.angle}`);
  const topicName = displayTopicName(context.topic);
  const fact = context.primaryFact
    ? displaySource(context.primaryFact, 145)
    : "现在能写进正文的确定事实还不够，必须先把事实边界说清楚";
  const comment = context.comment ? trimText(context.comment, 120) : "评论区最有价值的不是情绪，而是它暴露了普通人的真实疑问";
  const reference = context.reference
    ? displaySource(context.reference, 125)
    : "平台材料只能当语感和问题参考，不能当事实结论";
  const gate = context.gate ? trimText(context.gate, 120) : "情报材料谨慎可用，关键事实仍需复核";
  const direction = context.direction || "用户问题版：从评论区最朴素的疑问切入，解释为什么这件事和普通人有关。";
  const opening = directorOpening(context, `${topicName} 这件事，第一眼看，很容易被热闹带走。`);
  const bridge = directorBridge(context);

  if (isDocumentForensics && !isIpo) {
    return formatScriptWithInlineVisuals(buildDocumentForensicsDraft(context), context);
  }

  if (isCritique && !isIpo) {
    return formatScriptWithInlineVisuals(buildTechCritiqueDraft(context), context);
  }

  if (isInterfaceShift && !isIpo) {
    return formatScriptWithInlineVisuals(buildInterfaceShiftDraft(context), context);
  }

  if (isIpo) {
    return formatScriptWithInlineVisuals([
      directorOpening(context, `${topicName} 这件事，很多人第一反应会问：普通人到底能不能买，值不值得追？`),
      ``,
      `但我觉得，这个问题问早了。`,
      bridge ? `\n${bridge}` : ``,
      ``,
      `因为在这类超级 IPO 里，最重要的从来不是“热不热”，而是另一件事：谁先买，谁后买，谁最后承担未来的价格。`,
      ``,
      `先把事实边界说清楚。现在能作为底稿的 A 类事实是：${fact}。`,
      ``,
      `这能说明事件已经进入资本市场叙事，但不能自动说明它值得追，更不能说明它一定会涨。`,
      ``,
      `情报雷达给出的判断是：${gate}。这句话翻译过来就是，可以写选题，可以写用户情绪，但关键数字、交易时间和最终定价，正式发布前还要回到一手来源复核。`,
      ``,
      `平台上真正有价值的，不是大家都在喊马斯克，也不是大家都在喊史诗级 IPO。更值得看的是这种疑问：${comment}。`,
      ``,
      `这不是事实，它只是情绪。但这种情绪告诉我们，普通人真正担心的不是 SpaceX 强不强。大家都知道它强。真正的问题是：这么大的故事、这么高的预期，最后到底由谁来买单。`,
      ``,
      `所以这期的主轴不是“能不能买”。`,
      ``,
      `主轴应该是：${sentence(context.axis)}`,
      ``,
      `我会把它拆成三层。`,
      ``,
      `第一层，看事实。哪些是官方确认的，哪些只是媒体、平台和评论区的转述。这个边界如果不划清，后面所有判断都会变成情绪。`,
      ``,
      `第二层，看价格。伟大的公司也可能有很贵的价格。越是 SpaceX 这种公司，越容易让人把信仰当成收益，把未来当成今天就能兑现的资产。`,
      ``,
      `第三层，看顺序。主动投资者、散户、机构、指数资金，谁在前面，谁在后面，这比“首日涨多少”更值得普通人看懂。`,
      ``,
      `这里可以参考的材料包括：${reference}。但这些只能帮我们理解用户在问什么，不能替代事实来源。`,
      ``,
      `我的判断是，${topicName} 真正上市的不是一个股票代码，而是一种对未来的定价方式。`,
      ``,
      `${context.ending}`,
    ].join("\n"), context);
  }

  return formatScriptWithInlineVisuals(buildBusinessCommentaryDraft(context), context);
}

function replaceFinal(workbench, draftText) {
  const pattern = /【终稿】[ \t]*\n[\s\S]*?(?=\n## (?:画面设计|审核))/;
  if (!pattern.test(workbench)) throw new Error("工作台缺少 【终稿】 区块。");
  return workbench.replace(pattern, `【终稿】\n\n${draftText}\n`);
}

function updateOnePageStatus(markdown, risk, shortText = false) {
  return markdown
    .replace(/- 当前阶段：.*/, shortText ? "- 当前阶段：短图文首稿已生成，等待文体审核" : "- 当前阶段：主笔首稿已生成，等待编导画面设计")
    .replace(
      /- 下一步：.*/,
      shortText
        ? "- 下一步：审核短图文的现场感、判断密度、截图句、事实边界和风险边界。"
        : "- 下一步：编导模块补第一镜头、分镜表、素材优先级和制作边界。",
    )
    .replace(/- 最大风险：.*/, `- 最大风险：${risk}`)
    .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用");
}

function draft(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.publish_ready) throw new Error("该任务已经进入发布状态，不建议再自动生成首稿。");

  const existing = existingFinal(workbench);
  if (existing.length > 80 && args.write && !args.force) {
    throw new Error("工作台已有终稿；如需覆盖，请加 --force。");
  }

  const task = extractTaskInfo(workbench);
  const shortText = isShortTextTask(task);
  const profile = status.agent_profile || "legacy-pre-video";
  if (
    profile === "current" &&
    status.outline_gate_required &&
    (!status.outline_selected || status.outline_revisit_required)
  ) {
    throw new Error("方案大纲尚未选择或已因新反馈失效。请先运行 outline.mjs propose/select，再进入主笔。");
  }
  const hasExternalSection = workbench.includes("\n## 外部雷达");
  const hasOutlineSection = workbench.includes("\n## 方案大纲");
  const editorSection = extractSection(workbench, "主编判断", "情报雷达");
  const evidenceRadarSection = extractSection(
    workbench,
    "情报雷达",
    hasExternalSection ? "外部雷达" : hasOutlineSection ? "方案大纲" : "主笔",
  );
  const externalRadarSection = hasExternalSection
    ? extractSection(workbench, "外部雷达", hasOutlineSection ? "方案大纲" : "主笔")
    : "";
  const radarSection = [evidenceRadarSection, externalRadarSection].filter(Boolean).join("\n");
  const writerSection = extractSection(workbench, "主笔", workbench.includes("\n## 画面设计") ? "画面设计" : "审核");
  const visualSection = workbench.includes("\n## 画面设计") ? extractSection(workbench, "画面设计", "审核") : "";
  const director = extractDirector(visualSection);
  const axis = extractLineValue(editorSection, "一句话主轴");
  const angle = extractLineValue(editorSection, "切入角度");
  const ending = extractLineValue(editorSection, "结尾判断");
  if (!axis || !angle || !ending) throw new Error("主编还没有锁定主轴，请先运行 lock-axis。");

  const directions = extractDirections(writerSection);
  const primaryFacts = extractLinesBetween(radarSection, "- A 类事实：", "- B/C 类参考：");
  const references = extractLinesBetween(radarSection, "- B/C 类参考：", "- 评论/互动参考：");
  const comments = extractLinesBetween(radarSection, "- 评论/互动参考：", "- 仍需补采：");
  const tasks = extractLinesBetween(radarSection, "- 仍需补采：", "");
  const gate = extractLineValue(radarSection, "gate");
  const risk = pickImportantTask(tasks) || "正式发布前复核关键事实和来源边界。";
  const draftContext = {
    topic: task.topic,
    axis,
    angle,
    ending,
    gate,
    direction: directions[args.direction - 1] || directions[0] || "",
    primaryFact: primaryFacts[0] || "",
    primaryFacts,
    reference: chooseReference(references),
    comment: chooseComment(comments),
    references,
    director,
    shortText,
  };
  if (profile === "current" && !shortText && !args.input) {
    throw new Error(
      "current Agent 不再使用固定主笔模板。请先依据 voice.md、风格宪法、事实包和编导前置共创正文，再用 --input <脚本文件> 写入工作台。",
    );
  }
  const inputFile = args.input ? (path.isAbsolute(args.input) ? args.input : path.resolve(process.cwd(), args.input)) : "";
  if (inputFile && !fs.existsSync(inputFile)) throw new Error(`找不到主笔脚本：${inputFile}`);
  const draftText = inputFile ? readText(inputFile).trim() : buildDraft(draftContext);
  if (draftText.length < 80) throw new Error("主笔脚本内容不足，不能写入工作台。");
  
  // 口播字数：目标 1200 左右。只拦明显离谱的稿（硬线之外），建议区间之外只提示；
  // 口径只数口播，不含画面备注和发布包。短图文不是口播，不走这道卡。
  const constraints = readJson(path.join(runDir, "constraints.json"), {});
  const scriptMetrics = analyzeScriptMetrics(draftText);
  const spokenChars = scriptMetrics.spoken_chars || 0;
  const charTarget = resolveSpokenCharTarget(constraints);
  if (!shortText) {
    const detail = `当前口播 ${spokenChars} 字，目标 ${charTarget.target} 字左右（建议 ${charTarget.min}-${charTarget.soft_max}）。`;
    if (spokenChars < charTarget.hard_min || spokenChars > charTarget.hard_max) {
      const message = `口播字数偏离太多：${detail}低于 ${charTarget.hard_min} 或高于 ${charTarget.hard_max} 不写入；确实要写，加 --force，或在 constraints.json 的 spoken_char_target 里写明本条的区间。`;
      if (!args.force) throw new Error(message);
      console.warn(`[警告] 已强制写入。${message}`);
    } else if (spokenChars < charTarget.min || spokenChars > charTarget.soft_max) {
      console.warn(`[提示] ${detail}已写入，审核时会再看一次。`);
    }
  }
  
  // 思维基因校准检查：current profile 下，工作台应有基因校准记录（不进成稿）
  const hasGeneCalibration = /思维基因|基因校准|账本归因|时间差嗅觉|位置敏感/.test(workbench);
  if (profile === "current" && inputFile && !hasGeneCalibration) {
    console.warn("提示：工作台还没有思维基因校准记录。建议先用 voice.md 的思维基因五条（账本归因、下场验证、位置敏感、时间差嗅觉、信任不对劲）明确本题切入基因，校准结论可用 workbench.mjs note 写入工作台（不进成稿）。");
  }
  const lockAudit = verifyLockedSegments(draftText, constraints.locked_segments || []);
  if (lockAudit.required && !lockAudit.ok) {
    const failed = lockAudit.failures.map((item) => `${item.id}:${item.status}`).join("、");
    throw new Error(`锁定内容校验失败，主笔不得写入：${failed}。如用户更新了原音，请先显式更新 constraints.json。`);
  }
  // scriptMetrics 已在前面计算
  const updatedWorkbench = updateOnePageStatus(replaceFinal(workbench, draftText), trimText(risk, 120), shortText);
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    // 首稿冻结：只在还没有首稿存档时写 first-draft.md，--force 覆盖不动它。
    // 供成对学习用（pair.mjs save 会拿它和定稿对比）。
    const firstDraftPath = path.join(runDir, "first-draft.md");
    const firstDraftExists = fs.existsSync(firstDraftPath);
    if (!firstDraftExists) {
      fs.writeFileSync(firstDraftPath, `${draftText}\n`);
    }
    writeJson(statusPath, {
      ...status,
      current_stage: shortText ? "review_pending" : "visual_pending",
      next_action: shortText
        ? "审核短图文的现场感、判断密度、截图句、事实边界和风险边界。"
        : "编导模块补第一镜头、分镜表、素材优先级和制作边界。",
      content_type: shortText ? "short_text_judgment_flow" : "short_video_script",
      agent_profile: profile,
      writer_source: inputFile ? "authored-input" : "legacy-auto-template",
      writer_input_file: inputFile,
      writer_direction: args.direction,
      writer_draft_chars: draftText.length,
      writer_spoken_chars: scriptMetrics.spoken_chars,
      locked_segments_checked: lockAudit.checked,
      locked_segments_passed: lockAudit.ok,
      director_prewrite_used: hasDirector(director),
      ...(firstDraftExists ? {} : { first_draft_file: "first-draft.md", first_draft_hash: crypto.createHash("sha256").update(draftText).digest("hex").slice(0, 16), first_draft_at: now }),
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    direction: args.direction,
    chars: draftText.length,
    spoken_chars: scriptMetrics.spoken_chars,
    visual_note_chars: scriptMetrics.visual_note_chars,
    locked_segments_checked: lockAudit.checked,
    locked_segments_passed: lockAudit.ok,
    paragraphs: draftText.split(/\n+/).filter(Boolean).length,
    has_primary_fact: Boolean(primaryFacts[0]),
    has_comment: Boolean(comments[0]),
    director_prewrite_used: hasDirector(director),
    agent_profile: profile,
    writer_source: inputFile ? "authored-input" : "legacy-auto-template",
    writer_input_file: inputFile,
    axis,
    draft: draftText,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}主笔首稿：${result.run_id}`);
  console.log(`主轴：${result.axis}`);
  console.log(`总字数：${result.chars}｜口播字数：${result.spoken_chars}｜段落：${result.paragraphs}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.draft);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = draft(args);
  if (args.json) {
    const { draft: draftText, ...summary } = result;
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
