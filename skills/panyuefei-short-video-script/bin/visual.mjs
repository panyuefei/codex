#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { applyCreativeBrief, loadCreativeBrief, validateCreativeBrief } from "./creative-brief.mjs";
import { isTechProductCritique } from "../lib/content-theme.mjs";
import { extractFinalScript } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/visual.mjs [任务目录或 run_id] [选项]

常用选项:
  --prewrite  在主笔写稿前生成编导前置，不需要已有终稿
  --creative-brief 文件  current 版本必填；读取本题专属创意简报 JSON
  --force      已有画面设计时允许覆盖
  --write      写入 workbench.md 和 status.json；不加时只预览
  --json       输出 JSON 摘要

说明:
  默认读取主轴、情报边界和终稿，生成完整主创与编导设计。
  使用 --prewrite 时，先做三路创意发散与主创决策，再生成标志性场面、贯穿母题、证据发动机、导演模型和内部成片蓝图，让文字、画面、情绪、声音同步生长。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    force: false,
    prewrite: false,
    creativeBrief: "",
    write: false,
    json: false,
    help: false,
  };

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--prewrite") args.prewrite = true;
    else if (item === "--write") args.write = true;
    else if (item === "--force") args.force = true;
    else if (item === "--creative-brief") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--creative-brief 需要一个 JSON 文件路径");
      args.creativeBrief = value;
    }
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

function extractSection(text, heading, nextHeading) {
  const pattern = nextHeading
    ? new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## ${nextHeading})`)
    : new RegExp(`## ${heading}\\s*([\\s\\S]*?)(?=\\n## |$)`);
  return text.match(pattern)?.[1]?.trim() || "";
}

function extractLineValue(section, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`^- ${escaped}：(.+)$`, "m"));
  return cleanInline(match?.[1] || "");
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
    platforms: info["平台"] || "视频号",
    audience: info["受众"] || "未指定",
  };
}

function displayTopicName(topic) {
  return (
    cleanInline(topic)
      .replace(/\s*情报包导入测试\s*/g, "")
      .replace(/\s*冒烟测试\s*/g, "")
      .replace(/\s*自主测试\s*/g, "")
      .replace(/\s*科技产业批评\s*/g, "")
      .replace(/\s*产业批评\s*/g, "")
      .replace(/\s*测试\s*/g, "")
      .trim() || topic
  );
}

function focusEntity(topicName) {
  const latinName = cleanInline(topicName).match(/[A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*)*/)?.[0];
  return latinName || trimText(cleanInline(topicName).split(/[：:]/)[0], 24);
}

function splitParagraphs(script) {
  return script
    .split(/\n{2,}/)
    .map((item) => cleanInline(item))
    .filter(Boolean);
}

function escapeCell(text) {
  return cleanInline(text).replace(/\|/g, "/");
}

function visualComplete(section) {
  if (!section) return false;
  const rowCount = section
    .split("\n")
    .filter((line) => /^\|/.test(line) && !/---/.test(line))
    .length;
  return (
    /标志性场面：\S/.test(section) &&
    /贯穿母题：\S/.test(section) &&
    /视觉主轴：\S|第一镜头：\S/.test(section) &&
    rowCount >= 4
  );
}

function isTechCritiqueLike(text) {
  return isTechProductCritique(text);
}

function chooseVisualFamily(text) {
  const normalized = cleanInline(text);
  if (/官方.{0,8}(更新|更正|修订)|(?:更新|更正|修订|停用|下线|撤回|终止).{0,4}公告|发布页|页面顶部|版本记录|不再.{0,8}(使用|运营)|停用|下线|撤回|项目终止|change\s*log|changelog/i.test(normalized)) {
    return "document-event";
  }
  if (/浏览器|AI浏览器|AI 浏览器|AI搜索|AI 搜索|搜索|网页|Chrome|Comet|Atlas|AI Mode|AI Overviews|Search|地址栏|搜索框/.test(normalized)) {
    return "interface-shift";
  }
  if (/IPO|上市|估值|财报|营收|利润|股价|价格|投资|融资|成本|ROI|回本|复购/.test(normalized)) {
    return "business-ledger";
  }
  if (/发布会|大会|Open Day|技术日|车展|展台|峰会|现场|活动|论坛|演讲/.test(normalized)) {
    return "event-proof";
  }
  if (/制服|头盔|眼镜|手机|键盘|体脂秤|汽车|机器人|咖啡|硬件|设备|产品|App|小程序/.test(normalized)) {
    return "product-action";
  }
  if (/家庭|父母|孩子|同事|团队|公司|办公室|会议|客户|骑士|用户/.test(normalized)) {
    return "human-reaction";
  }
  return "explainable-proof";
}

const directorModelLabels = {
  "playable-experiment": "可玩实验型",
  "object-documentary": "物件纪录型",
  "relationship-scenario": "关系情境型",
  "personal-manifesto": "个人宣言型",
  "document-forensics": "版本考古型",
  "critical-contrast": "批判对照型",
  "evidence-commentary": "证据评论型",
};

function chooseDirectorModel(text, family, isCritique) {
  const normalized = cleanInline(text);
  if (/官方.{0,8}(更新|更正|修订)|(?:更新|更正|修订|停用|下线|撤回|终止).{0,4}公告|发布页|页面顶部|版本记录|不再.{0,8}(使用|运营)|停用|下线|撤回|项目终止|change\s*log|changelog/i.test(normalized)) {
    return "document-forensics";
  }
  if (/杀死|告别|离开|辞职|改名|重生|宣言|九年|十年|创业复盘|个人转型|最后一位员工|从今天起|我不想再演/.test(normalized)) {
    return "personal-manifesto";
  }
  if (/家庭|父母|孩子|女儿|儿子|夫妻|一家人|全家|争论|吵起来|专业大战|同事反应|客户反应/.test(normalized)) {
    return "relationship-scenario";
  }
  if (isCritique) return "critical-contrast";
  if (/游戏|实验|挑战|测试|考试|公开批卷|PK|比赛|求生|隐藏结局|反扣手机|只用.+完成|一天体验/.test(normalized)) {
    return "playable-experiment";
  }
  if (/制服|头盔|眼镜|手机|键盘|体脂秤|汽车|机器人|咖啡机|硬件|设备|穿上|拿在手里|拆开|拉链|反光条/.test(normalized)) {
    return "object-documentary";
  }
  if (["product-action", "human-reaction"].includes(family)) {
    return family === "human-reaction" ? "relationship-scenario" : "object-documentary";
  }
  return "evidence-commentary";
}

function directorModelLabel(model) {
  return directorModelLabels[model] || directorModelLabels["evidence-commentary"];
}

const creativeRouteLabels = {
  action: "A 行动实证型",
  human: "B 人物纪录型",
  concept: "C 观念场面型",
};

function chooseCreativeRoute(directorModel) {
  if (["playable-experiment", "object-documentary"].includes(directorModel)) return "action";
  if (["relationship-scenario", "personal-manifesto"].includes(directorModel)) return "human";
  return "concept";
}

function buildAudienceFeeling({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "先被一行不起眼的更新刺中，再沿版本和日期逐步改判，最后意识到退出本身也暴露了一家公司的真实能力。";
  if (directorModel === "playable-experiment") return "先想参与，再意识到每一次选择都有代价，最后从兴奋落到清醒。";
  if (directorModel === "object-documentary") return "先被一个细节吸引，随后看见它怎样改变真实工作，最后留下尊重。";
  if (directorModel === "relationship-scenario") return "先替人物着急，再跟着验证，最后看见关系从争论变成共同判断。";
  if (directorModel === "personal-manifesto") return "先被不可逆动作刺中，再理解失去的代价，最后接受一次决绝的重构。";
  if (directorModel === "critical-contrast" || isCritique) return "先感到不对劲，再看见错位证据，最后把情绪变成冷静的产业警惕。";
  return "先被一个具体证据抓住，再逐层看清利益关系，最后记住潘越飞的判断。";
}

function buildCoreConflict({ topicName, axis, directorModel, isCritique }) {
  const subject = trimText(axis || topicName, 48);
  if (directorModel === "document-forensics") return `同一份官方材料里，最醒目的发布承诺与最不起眼的后续更新发生冲突；真正的问题是哪些东西退出了，哪些能力被留下。`;
  if (directorModel === "playable-experiment") return `“${subject}”不是一项功能，而是一场必须当场选择、当场承担结果的实验。`;
  if (directorModel === "object-documentary") return `“${topicName}”看起来只是一个物件，真正冲突是它能否进入真实工作并改变人的处境。`;
  if (directorModel === "relationship-scenario") return `同一件事里的人各有一套“我觉得”，产品或数据能不能把争论变成可共同验证的判断。`;
  if (directorModel === "personal-manifesto") return `潘越飞必须亲手结束一个仍有感情的旧身份，才能说明“${subject}”为什么已经不可逆。`;
  if (directorModel === "critical-contrast" || isCritique) return `舞台已经把“${subject}”讲成未来，真实工作却仍在追问它能不能交付。`;
  return `表面上大家都在解释“${topicName}”，真正冲突是谁先获益、谁承担成本、谁有权定义结果。`;
}

function buildPictureContribution({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "画面负责让原始承诺、更新时间、被撤下的名称和被保留的能力发生物理变化；口播负责解释这种变化对产品和产业意味着什么。";
  if (directorModel === "playable-experiment") return "画面先给选择、犹豫和结果，口播只解释结果背后的机制；不让旁白提前剧透。";
  if (directorModel === "object-documentary") return "画面负责触感、重量、动作和真实环境，口播负责把细节翻译成产品与商业价值。";
  if (directorModel === "relationship-scenario") return "画面保留人物没有说出口的迟疑、对视和变化，口播只补充事实和判断。";
  if (directorModel === "personal-manifesto") return "旧素材和不可逆动作先制造失去，口播不替观众哭，只说明为什么必须发生。";
  if (directorModel === "critical-contrast" || isCritique) return "画面主动拆穿宣传语言：口播说承诺时切真实任务，口播讲能力时切未完成的工作。";
  return "证据先出现、判断后抵达；画面负责让观众自己看见关系，口播负责命名这层关系。";
}

function buildSignatureScene({ topicName, axis, directorModel, isCritique }) {
  const subject = trimText(axis || topicName, 36);
  if (directorModel === "document-forensics") {
    return `潘越飞把同一官方页面的原始承诺和更新后口径打印成上下两层；亲手撕下“${focusEntity(topicName)}”产品名牌放进“退出”档案，把官方明确保留的能力卡继续留在工作台。`;
  }
  if (directorModel === "playable-experiment") {
    return `潘越飞把“${subject}”做成一张只能二选一的任务卡，请真实参与者当场选择；选择落下后，屏幕立即显示结果和代价，镜头不切，保留第一反应。`;
  }
  if (directorModel === "object-documentary") {
    return `同一组动作里，${topicName}从桌上被潘越飞拿起/穿上，再由真实使用者接过进入工作现场；近景触感声自然过渡为环境原声。`;
  }
  if (directorModel === "relationship-scenario") {
    return `把同一个关键问题分别交给关系中的双方作答，答案并排放到桌上；产品证据出现后不急着讲功能，先拍他们重新看彼此的反应。`;
  }
  if (directorModel === "personal-manifesto") {
    return `潘越飞当着镜头完成一次无法撤回的改名、删除、关门或交接；动作完成后留三秒安静，再用真实旧影像回答“为什么是今天”。`;
  }
  if (directorModel === "critical-contrast" || isCritique) {
    return `发布会画面停在最像未来的一帧，潘越飞把一张写着真实客户任务的工单贴到屏幕上，逐项核对能否完成；最后只留下仍未被接走的那份工作。`;
  }
  return `潘越飞把“${subject}”画成一张桌面账本，证据每出现一次就移动一枚代表利益方的筹码；最后镜头停在那个一直承担成本却没有被看见的位置。`;
}

function buildRecurringMotif({ topicName, directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "一条‘UPDATE/更新’纸带出现三次：开场像不起眼的页眉，中段覆盖旧承诺，结尾变成一张可追溯的变更记录。";
  if (directorModel === "playable-experiment") return "一张选择卡/计分条出现三次：开场提出选择，中段累计代价，结尾成为真实结果。";
  if (directorModel === "object-documentary") return `${topicName}的一个可听见、可触摸的细节出现三次：先是好奇，中段成为证据，结尾进入真实工作。`;
  if (directorModel === "relationship-scenario") return "同一张问题卡或同一个座位关系出现三次：各说各话、共同核验、最后一起作出选择。";
  if (directorModel === "personal-manifesto") return "旧名字/旧门牌/旧文件夹出现三次：仍在使用、被取下、以历史材料身份被保存。";
  if (directorModel === "critical-contrast" || isCritique) return "暂停键与真实工单出现三次：暂停宣传、核对能力、最后把工单交给真正能完成它的人。";
  return "桌面账本与筹码出现三次：问题未分配、利益重新移动、责任最终落位。";
}

function buildLastImage({ topicName, directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "产品名牌被收入带日期的档案盒，工作台上只留下官方确认仍会继续的能力卡；最后一声扫描确认后不再补 Logo。";
  if (directorModel === "playable-experiment") return "参与者看着自己的最终选择和结果，不再看镜头；潘越飞的最后一句判断落完后保留现场原声。";
  if (directorModel === "object-documentary") return `${topicName}离开展示台，进入真实使用者的手、身体或工作现场；镜头停在动作完成，而不是停在 Logo。`;
  if (directorModel === "relationship-scenario") return "关系中的两个人在同一张证据前继续讨论或共同操作，开场的对立构图已经变成并肩构图。";
  if (directorModel === "personal-manifesto") return "旧标识被收进档案盒，新名字留在真实工作空间里；潘越飞不看镜头，完成最后一个动作。";
  if (directorModel === "critical-contrast" || isCritique) return "发布会大屏熄灭，只剩真实工作现场和那张工单；观众看到它是否真的被接走。";
  return "桌面上只留下最后承担责任的那枚筹码和对应证据，潘越飞的手退出画面。";
}

function buildEvidenceEngine({ topicName, directorModel }) {
  if (directorModel === "document-forensics") return "主证据是同一一手来源的原始发布、更新时间和准确原文；辅证据是产品当时的测试状态、承诺指标与公司后续规模。官方未解释的原因一律留白。";
  if (directorModel === "playable-experiment") return `主证据是可重复的真实实验结果；辅证据是参与者反应、${topicName}操作记录和官方能力边界。`;
  if (directorModel === "object-documentary") return `主证据是物件进入真实工作后的动作结果；辅证据是使用者原声、细节微距和官方/客户资料。`;
  if (directorModel === "relationship-scenario") return "主证据是关系前后的可见变化；辅证据是双方原话、操作屏幕、数据与现场观察。";
  if (directorModel === "personal-manifesto") return "主证据是不可逆动作与真实旧档案；辅证据是当事人原声、时间线和组织/账号变化。";
  if (directorModel === "critical-contrast") return "主证据是宣传承诺与真实任务逐项核对；辅证据是客户账本、官方口径、现场表现和可复现测试。";
  return "主证据是一条能改变利益关系的关键事实；辅证据是官方来源、数据账本、现场和真实人物反馈。";
}

function scoreCreativeRoute(id, selectedRoute) {
  const scores = {
    action: [22, 21, 16, 14, 9, 4],
    human: [21, 21, 18, 13, 8, 4],
    concept: [22, 21, 15, 14, 8, 4],
  }[id];
  const adjusted = [...scores];
  if (id === selectedRoute) {
    adjusted[0] = Math.min(25, adjusted[0] + 2);
    adjusted[1] = Math.min(25, adjusted[1] + 4);
    adjusted[2] = Math.min(20, adjusted[2] + 2);
    adjusted[3] = Math.min(15, adjusted[3] + 1);
  }
  return adjusted.reduce((sum, value) => sum + value, 0);
}

function buildCreativeRoutes({ topicName, axis, directorModel, isCritique }) {
  const subject = trimText(axis || topicName, 38);
  const selectedRoute = chooseCreativeRoute(directorModel);
  const isDocument = directorModel === "document-forensics";
  const routes = [
    {
      id: "action",
      label: creativeRouteLabels.action,
      concept: isDocument
        ? `把“${subject}”做成一次桌面复盘：按原始承诺搭出任务工位，再逐项拆掉官方已经不再确认的部分。`
        : `让潘越飞亲自把“${subject}”变成一项当天必须完成、能看到成败和代价的任务。`,
      signature: isDocument
        ? "原始承诺每读出一项，就把对应任务卡放上工作台；更新原文出现后，只撤走有一手证据支持撤走的卡。"
        : "从结果倒推过程：先亮出成败，再完整保留一次关键操作和人的第一反应。",
      emotion: isDocument ? "好奇 -> 复原 -> 拆解 -> 克制" : "好奇 -> 压力 -> 结果 -> 清醒",
      evidence: isDocument ? "原始承诺 + 更新原文 + 任务卡变化" : "实测结果 + 操作记录 + 人物反应",
      sound: isDocument ? "标签打印、卡片落桌和撤下声；不用模拟机器人故障音。" : "操作声、结果提示声、短暂静音；美术服从真实空间。",
      feasibility: isDocument ? "工作室可执行，但不能伪造产品实测；只能复原官方已披露的任务关系。" : "短视频工作室可执行；需产品/道具、录屏和至少一位真实参与者。",
    },
    {
      id: "human",
      label: creativeRouteLabels.human,
      concept: isDocument
        ? `找到真正参与过相关项目、采购或一线运营的人，让一行官方更新与他的真实工作记忆互相校验。`
        : `找一位真正被“${subject}”改变选择的人，让观众先看见他的困境，再看技术或商业机制怎样介入。`,
      signature: isDocument
        ? "让当事人先看原始发布页，再翻到更新行；镜头留在他的停顿，不用旁白替他下结论。"
        : "同一个问题在变化前后问两次，第二次先拍表情和动作，不急着给答案。",
      emotion: isDocument ? "记忆 -> 迟疑 -> 核对 -> 释义" : "不安/冲突 -> 理解 -> 验证 -> 关系变化",
      evidence: isDocument ? "当事人原声 + 连续现场 + 官方版本记录" : "人物原话 + 连续现场 + 前后选择 + 外部证据",
      sound: isDocument ? "人物翻页、停顿与环境声；不铺持续煽情音乐。" : "人物原声、环境底噪和停顿；美术保留生活纹理。",
      feasibility: isDocument ? "只有找到可核验的一线当事人才成立；没有人物时不得用演员代替。" : "需要真实人物授权和可跟拍场景；没有人物时不能假演。",
    },
    {
      id: "concept",
      label: creativeRouteLabels.concept,
      concept: isDocument
        ? `把“${subject}”做成一份能被翻页、覆盖、撕下和归档的版本档案，让一行更新真的改变整张画面的意义。`
        : `把“${subject}”变成一套会随证据改变的视觉装置、物件关系或空间调度，让剪辑本身完成论证。`,
      signature: isDocument
        ? "同一官方页面打印成上下两层：更新纸带覆盖原始承诺，产品名牌进入退出档案，被明确保留的能力继续留在工作台。"
        : isCritique
          ? "把最漂亮的宣传画面按下暂停，再让真实工单逐项覆盖承诺。"
          : "每出现一条证据就移动一个物件或筹码，直到利益与责任关系在画面里重新排好。",
      emotion: isDocument ? "发现 -> 怀疑 -> 核对 -> 改判" : "陌生 -> 看懂 -> 反转 -> 判断",
      evidence: isDocument ? "同一一手来源的前后口径 + 日期 + 原文 + 明确未知项" : "官方/数据证据 + 实物装置 + 现场/屏幕核验",
      sound: isDocument ? "热敏打印、扫描确认、纸带覆盖；美术从官方页面和仓储标签提取。" : "重复机械声或物件声作为母题；美术使用本题专属形状和材质。",
      feasibility: isDocument ? "工作室半天可完成：打印长页、标签、透明片和档案盒，不依赖产品或外拍权限。" : "需半天美术预制和轻动效，不依赖大场景或复杂特效。",
    },
  ].map((route) => ({ ...route, score: scoreCreativeRoute(route.id, selectedRoute) }));
  return { selectedRoute, routes };
}

function buildCreativeDecision({ selectedRoute, routes, directorModel }) {
  const selected = routes.find((route) => route.id === selectedRoute);
  const alternatives = routes.filter((route) => route.id !== selectedRoute).sort((a, b) => b.score - a.score);
  const reason = directorModel === "document-forensics"
    ? "这个题真正独有的入口不是机器人，而是同一官方页面发生了版本变化。让更新纸带改变物件关系，比模拟一场无法实测的机器人挑战更准确，也更可执行。"
    : ({
    action: "这个题最需要一个真实动作和可见结果来建立可信度，先做再判断，比先讲观点更像潘越飞。",
    human: "这个题的价值最终落在人和关系的变化，人物不是案例插图，而是整条片的叙事发动机。",
    concept: "这个题抽象关系较多，需要一个可反复变化的视觉机制，让观众在听懂之前先看懂。",
  }[selectedRoute]);
  return {
    selectedRouteLabel: selected.label,
    reason,
    auxiliaryRouteLabel: alternatives[0]?.label || "无",
    notSelected: alternatives.map((route) => `${route.label}：${route.id === "human" ? "真实人物条件不足时不可假演" : route.id === "action" ? "若没有可核验结果会沦为噱头" : "概念装置不能替代真实证据"}`).join("；"),
    dedup: directorModel === "personal-manifesto"
      ? "保留《我杀死了锌财经》的真实代价与全屏美术能力，但不复用改名、三段大字卡和半调拼贴。"
      : directorModel === "document-forensics"
        ? "不复用固定黑色网格、青色顶标题、横屏网页框或机器人 B-roll 拼盘；本题用白色官方长页、仓储标签和版本纸带建立独立视觉世界。"
      : "避开近期高频的固定黑色网格、全程青色顶标题、横屏内容框和“口播-截图-口播”循环；为本题单独建立母题。",
    rejectedCliches: "泛科技 B-roll、功能清单、通用数据流、只在开头有创意、中段退回说明书、Logo 结束。",
  };
}

function buildArtWorld({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "不用通用暗黑科技壳。以官方网页白、档案灰、纸箱棕和品牌唯一识别色建立‘版本仓库’；日期、原文和状态章都是可拍实物，不是悬浮 UI。";
  if (directorModel === "playable-experiment") return "真实空间为底，选择卡、计分和结果只使用一种高识别警示色；界面像规则系统，不做电竞式满屏特效。";
  if (directorModel === "object-documentary") return "从物件本身提取材质、颜色和光线；微距保留纹理，进入工作现场后让自然环境接管，不套统一科技壳。";
  if (directorModel === "relationship-scenario") return "生活化、明亮但不广告；用座位关系、桌面物件和屏幕位置组织构图，轻喜剧元素只在压力释放处出现。";
  if (directorModel === "personal-manifesto") return "为本题建立独立全屏竖构图，用真实旧素材的年代质感决定颜色和字体；高密度拼贴与安静空镜交替。";
  if (directorModel === "critical-contrast" || isCritique) return "官方舞台色只属于“承诺”，真实工作现场保持中性和可检查；两套视觉世界发生碰撞，不使用泛科幻冷蓝背景。";
  return "从核心证据提取一组专属物件、形状和颜色；结构图像桌面工具，不像咨询报告，不沿用固定黑蓝模板。";
}

function buildPerformanceDirection({ directorModel }) {
  if (directorModel === "document-forensics") return "潘越飞像编辑和验收员，不像判官：找到更新、对日期、覆盖旧口径、拆分产品与能力；遇到官方没解释的原因，手停住并明确说‘这里不知道’。";
  if (directorModel === "playable-experiment") return "潘越飞负责立规则和追问，不替参与者表演结果；选择前后保留手、眼神、犹豫和一句原声。";
  if (directorModel === "object-documentary") return "动作必须完整：拿起、打开、穿戴、交接、使用；潘越飞少对镜展示，多在真实任务中与物件发生关系。";
  if (directorModel === "relationship-scenario") return "先让人物彼此说话，不让所有人都朝镜头汇报；反应镜头早于功能解释，保留对视、沉默和打断。";
  if (directorModel === "personal-manifesto") return "关键动作不重演，不用夸张表情；让潘越飞在动作后停住，旧伙伴和真实空间提供情绪反作用。";
  if (directorModel === "critical-contrast") return "潘越飞像检查员而不是吐槽者：暂停、核对、划掉、追问；情绪靠动作累积，不靠皱眉和高声。";
  return "潘越飞先观察证据再接管判断；每次回到口播镜头都必须完成一个新的动作或关系变化。";
}

function buildEditingArgument({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "剪辑按版本而不是素材类别推进：原始承诺 -> 页顶更新 -> 哪些被撤下 -> 哪些被留下 -> 产业判断。每一次切换都由同一行文字、同一日期或同一张标签发生状态变化触发。";
  if (directorModel === "playable-experiment") return "剪辑按因果而不是素材类别推进：选择 -> 结果 -> 反应 -> 解释；每段功能说明都被一次真实后果打断。";
  if (directorModel === "object-documentary") return "用动作匹配把细节切到用途：拉链合上 -> 人进入街头，按钮按下 -> 工作结果出现；细节不是陈列，是因果。";
  if (directorModel === "relationship-scenario") return "先切反应再切答案，先让观众猜人物会不会改变；同一问题的前后镜头形成时间回声。";
  if (directorModel === "personal-manifesto") return "过去和现在用同位置、同动作匹配剪辑；关键失去后故意不切，让安静成为论证的一部分。";
  if (directorModel === "critical-contrast" || isCritique) return "每个宣传承诺后硬切一个真实任务或未完成结果；越漂亮的舞台，下一刀越具体、越安静。";
  return "证据先于结论出现，筹码/关系随证据移动；最后才回潘越飞命名观众已经看见的关系。";
}

function buildSoundMotif({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "同一个扫描确认声出现三次：找到更新、确认停用、确认保留项；第二次先给一声错误提示，结尾只留档案盒合上的原声。";
  if (directorModel === "playable-experiment") return "同一个“确认/落子”声出现三次：立规则、关键选择、最终结果；最后一次不加 BGM。";
  if (directorModel === "object-documentary") return "选物件最有辨识度的触感声作为母题，开场近距离听，中段与工作环境混合，结尾只留真实环境声。";
  if (directorModel === "relationship-scenario") return "同一个问题被说两次；第一次被争论打断，第二次在安静中得到共同回答。";
  if (directorModel === "personal-manifesto") return "用门锁、键盘确认、纸张或收纳盒的声音标记不可逆动作；动作后短暂静音。";
  if (directorModel === "critical-contrast" || isCritique) return "发布会掌声三次被暂停键切断，随后换成真实工作现场声；结尾不恢复掌声。";
  return "筹码落桌/纸张翻页声随证据出现，最后一声落下后留半秒空白再说结论。";
}

function buildVisualPayoff({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "开场那行更新只是页面顶部的小字，结尾它已经重排整张工作台：产品退出、能力留存、未知原因仍为空白。";
  if (directorModel === "playable-experiment") return "开场只看见规则，结尾看见规则对真实人的影响；实验结果必须改变一个选择。";
  if (directorModel === "object-documentary") return "开场物件被观看，结尾物件被使用；展示价值兑现为真实工作价值。";
  if (directorModel === "relationship-scenario") return "开场人物分处画面两边，结尾共同面对同一证据或完成同一动作。";
  if (directorModel === "personal-manifesto") return "开场旧身份仍占据空间，结尾它被妥善保存但不再支配现在；新身份通过真实动作出现。";
  if (directorModel === "critical-contrast" || isCritique) return "开场未来感来自舞台，结尾未来感必须由一份真实工作是否被接走来兑现。";
  return "开场利益关系混乱，结尾责任与收益在画面里完成重新落位；结论不是新信息，而是对可见结果命名。";
}

function buildMidsectionPayoff({ directorModel }) {
  if (directorModel === "document-forensics") return "中段每确认一条事实，就必须改变一次纸带、标签、档案格或时间线；连续两段机器人素材必须被原始页面或桌面动作打断。";
  if (directorModel === "playable-experiment") return "中段每解释一项能力，必须立刻兑现一次选择、失败、成功或真人反应，创意不能只停在开头。";
  if (directorModel === "object-documentary") return "中段每个物件细节都要切到真实用途和使用者状态，连续两段官方材料必须打断。";
  if (directorModel === "relationship-scenario") return "中段每个功能都回到提出问题的人，答案之后先看关系是否变化，再进入下一点。";
  if (directorModel === "personal-manifesto") return "中段每个判断都由一段真实旧素材或当下动作托住，通用象征画面不得连续出现。";
  if (directorModel === "critical-contrast") return "中段持续执行“承诺 -> 任务 -> 结果 -> 账本”，不能在开场对照后退回参数介绍。";
  return "中段每 25-35 秒必须让证据改变一次桌面关系、人物选择或下一步行动。";
}

function buildVisualProposition({ topicName, axis, directorModel, isCritique }) {
  const subject = trimText(axis || topicName, 42);
  if (directorModel === "document-forensics") {
    return `让同一份官方页面的前后口径在镜头里发生物理变化，把“${subject}”从一行更新拍成一次产品退出与能力留存。`;
  }
  if (directorModel === "playable-experiment") {
    return `让潘越飞把“${subject}”变成一场真的能参与、能选择、能看到代价的实验。`;
  }
  if (directorModel === "object-documentary") {
    return `让“${topicName}”里的核心物件真正进入潘越飞手里或身上，每个细节只证明一个价值。`;
  }
  if (directorModel === "relationship-scenario") {
    return `先让一组真实关系围绕“${subject}”发生分歧，再让产品、数据或机制改变他们的选择。`;
  }
  if (directorModel === "personal-manifesto") {
    return `先拍下一个不可逆动作，再用真实旧素材解释潘越飞为什么必须完成“${subject}”。`;
  }
  if (directorModel === "critical-contrast" || isCritique) {
    return `把“${subject}”拍成舞台承诺与真实工作之间的错位，让不安有可见证据。`;
  }
  return `让一个关键证据先进入画面，再由潘越飞把“${subject}”从现象翻译成商业判断。`;
}

function buildEmotionArc({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "发现 -> 怀疑 -> 核对 -> 分离产品与能力 -> 克制判断";
  if (directorModel === "playable-experiment") return "好奇 -> 压力 -> 选择 -> 参与 -> 清醒";
  if (directorModel === "object-documentary") return "好奇 -> 细节惊讶 -> 人物认同 -> 尊重 -> 庄重";
  if (directorModel === "relationship-scenario") return "冲突/焦虑 -> 验证 -> 掌控 -> 关系变化 -> 松弛";
  if (directorModel === "personal-manifesto") return "冷静 -> 自剖 -> 失去 -> 重构 -> 决绝";
  if (directorModel === "critical-contrast" || isCritique) return "不适 -> 对照 -> 账本验证 -> 产业警惕 -> 冷静判断";
  return "好奇 -> 证据累积 -> 关系看清 -> 商业判断 -> 状态收束";
}

function buildEvidenceChain({ directorModel, topicName }) {
  const common = "潘越飞本人拥有观点；真实人物/现场制造可信度和情绪；屏幕、数据或官方资料证明判断；复杂关系再用结构图收束";
  if (directorModel === "document-forensics") return "同一官方页面的原始承诺与更新原文是 A 类证据；发布日期、更新日期、测试状态和规模数据负责建立时间关系；潘越飞只解释证据改变了什么，未公开原因明确留白。";
  if (directorModel === "playable-experiment") return `${common}。本题必须额外保留真实参与者的选择、犹豫或结果。`;
  if (directorModel === "object-documentary") return `${common}。让${topicName}的核心物件贯穿始终，物件细节与真实使用现场一一对应。`;
  if (directorModel === "relationship-scenario") return `${common}。产品功能必须绑定某个具体人物的问题和反应。`;
  if (directorModel === "personal-manifesto") return `${common}。真实旧照片、旧视频、账号/组织变化优先于通用象征素材。`;
  return `${common}。`;
}

function buildVisualGrammar({ directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "页面长卷、更新纸带、日期章、产品/能力双档案、状态标签和原文局部放大；所有动效都对应真实的覆盖、撕下、归档或保留。";
  if (directorModel === "playable-experiment") return "结果先行、选择题/计分/结局卡、操作录屏、真人试玩；视觉能量来自参与过程，不来自花哨转场。";
  if (directorModel === "object-documentary") return "穿上/拿起/拆开、物件微距、第一视角使用、真实街头或工作现场；品牌色只做连续线索。";
  if (directorModel === "relationship-scenario") return "真实关系场景、反应特写、手机/屏幕介入、前后对照；轻喜剧花字只负责降压，不抢人物。";
  if (directorModel === "personal-manifesto") return "不可逆动作、暖暗棚拍、旧素材、克制大字卡和少量拼贴；冲击画面与安静停顿交替。";
  if (directorModel === "critical-contrast" || isCritique) return "官方形象校准、舞台/工作流分屏、暂停定格、冷静证据卡和商业账本；避免泛科幻。";
  return "潘越飞出镜接管判断，现场、屏幕和结构图轮换；一镜只承担一个信息任务。";
}

function buildLayoutStrategy({ directorModel }) {
  if (directorModel === "personal-manifesto") {
    return "使用本题专属的全屏 9:16 构图；视觉模板服从情绪。有效叙事画面目标占手机屏幕约 70%，不得长期低于 60%；只保留平台安全区，不保留装饰性大留黑。";
  }
  return "原生 9:16 动态版式：完整标题只在前 5-8 秒和章节重置短暂出现；人物段让脸和动作占主画面；证据段允许录屏/截图全屏破壳；判断段再由潘越飞接管。有效叙事画面目标约 70%，不得长期低于 60%，顶部标题、字幕框和水印不能同时挤压证据。";
}

function buildEditRhythm({ directorModel }) {
  const base = "0-8 秒完成结果/动作、人物反应、核心问题三击；8-20 秒用一个 3-6 秒连续场景建立真实感；中段每 25-35 秒完成一次‘问题 -> 证据 -> 反应 -> 潘越飞判断’；每 45-60 秒换场景或视觉语法；结尾稳定停留 6-10 秒";
  if (directorModel === "personal-manifesto") return `${base}。重要旧影像、改名或告别动作允许停 2-4 秒，三次核心判断才使用高密度拼贴。`;
  if (directorModel === "playable-experiment") return `${base}。每个玩法/选择必须及时兑现一个结果或真人反应，避免连续两段产品解释。`;
  if (directorModel === "relationship-scenario") return `${base}。每轮产品功能都回到提出问题的人，保留停顿、对视和重叠说话。`;
  if (directorModel === "object-documentary") return `${base}。物件细节、人物使用、环境全景轮换，官方海报不得连续超过两屏。`;
  return `${base}。`;
}

function buildRealReaction({ directorModel }) {
  if (directorModel === "document-forensics") return "没有一线当事人时不编反应；用潘越飞读到更新后的停顿、手部核对和明确的‘原因未知’代替假采访。若能找到当事人，再让真实原声升级证据。";
  if (directorModel === "personal-manifesto") return "优先使用员工离开、旧伙伴、真实办公室和潘越飞停顿；没有真实反应时宁可留安静动作，不编演情绪。";
  if (directorModel === "object-documentary") return "至少出现一次真实使用者的手、脸、动作或工作状态，不能全片只有潘越飞和产品美图。";
  if (directorModel === "relationship-scenario") return "至少保留一轮未经台词腔处理的真实反应：犹豫、沉默、争论、笑或松口气。";
  if (directorModel === "playable-experiment") return "至少保留一位参与者在选择前后的反应和一句原声，结果比功能列表更重要。";
  return "至少安排一个未经编造的真人反应或现场原声；无法拍人时，用真实操作结果和可核验屏幕证据替代。";
}

function buildScreenReadability() {
  return "一屏只证明一个数字、一句话或一个动作；先裁切、放大，再至少停留到普通手机能看清。竖向 UI 优先全屏，横向页面拆成局部镜头；证据出现时必须收起顶部大标题，只保留来源机构和日期。";
}

function buildSoundDirection({ directorModel }) {
  if (directorModel === "document-forensics") return "以热敏打印、纸带撕下、扫描确认和档案盒合上声组织段落；官方发布素材的热闹声只出现一次，更新出现时立即抽空 BGM。";
  if (directorModel === "playable-experiment") return "保留点击、选择、结果提示和参与者原声；BGM 只托节奏，不连续制造兴奋。";
  if (directorModel === "object-documentary") return "优先收拉链、魔术贴、头盔扣、脚步、车流等物件和环境原声，让触感承担情绪。";
  if (directorModel === "relationship-scenario") return "保留停顿、重叠说话、翻书和手机操作声；轻喜剧音效少量使用，不能替人物表演情绪。";
  if (directorModel === "personal-manifesto") return "开场和关键告别处使用房间底噪或短暂静音；重音只落在三个判断，不让整片持续高压。";
  return "用现场原声建立可信度，用短暂静音标记判断转折；不要用持续高能 BGM 抹平情绪峰谷。";
}

function buildEndingHold({ directorModel }) {
  if (directorModel === "document-forensics") return "停在产品名牌归档、保留项仍在工作台的状态 6-10 秒；原因未知的空格不能被补成推测，编辑性结尾之后再单独处理 CTA。";
  if (directorModel === "object-documentary") return "回到物件进入真实工作现场的动作，稳定停留 6-10 秒，不以 Logo 或官方海报结束。";
  if (directorModel === "relationship-scenario") return "回到关系变化后的安静动作或表情，稳定停留 6-10 秒，不再补新功能。";
  if (directorModel === "personal-manifesto") return "回到不可逆动作完成后的潘越飞或真实旧场景，给最后判断留下 6-10 秒呼吸。";
  if (directorModel === "playable-experiment") return "回到参与者的最终选择或结果画面，停留 6-10 秒，让判断落在人身上。";
  return "回到第一镜头对应的人、物件或动作，稳定停留 6-10 秒；最后一击不使用泛科技 B-roll。商单 CTA 与编辑性结尾至少隔一个呼吸，必要时另做尾卡。";
}

function buildBracketPolicy() {
  return "终稿的括号画面备注不设条数，每条独占一行，写成观众看得到、拍得出来的镜头，不写“画面：”前缀；证据链、节拍、版式和声音设计只留在内部成片蓝图。";
}

function buildVisualAxis({ topicName, axis, family, isCritique }) {
  const axisText = trimText(axis || topicName, 42);
  if (family === "document-event") {
    return `把“${axisText}”拍成一次版本变更：原始承诺占满画面，一行后续更新进入后，产品名牌、保留能力和未知原因被重新归档。`;
  }
  if (isCritique) {
    return `把“${axisText}”拍成一组对照：台上可展示的未来感，对不上真实工作里的交付压力。`;
  }
  if (family === "interface-shift") {
    return `把“${axisText}”拍成入口迁移：左边是传统搜索和网页，右边是 AI 答案和代理，网页从目的地变成素材。`;
  }
  if (family === "business-ledger") {
    return `把“${axisText}”拍成一张能看懂的商业账本：谁先受益、谁承担成本、谁最后买单。`;
  }
  if (family === "event-proof") {
    return `把“${axisText}”拍成现场证据链：先看到发布/现场，再用截图、数据和人物反应证明判断。`;
  }
  if (family === "product-action") {
    return `把“${axisText}”拍成一个真实动作挑战：不用讲功能清单，让观众看到它到底能不能完成一件事。`;
  }
  if (family === "human-reaction") {
    return `把“${axisText}”拍成人的反应变化：先有冲突，再让产品、数据或机制介入，最后看关系怎么改变。`;
  }
  return `把“${axisText}”拍成问题被拆开的过程：先给具体现象，再用证据、对比和结构图把判断落地。`;
}

function buildHook({ topicName, family, directorModel, isCritique }) {
  if (directorModel === "document-forensics") {
    return `极近景只拍官方页面顶部的一行更新，热敏打印机把它吐出来；潘越飞把纸带横贴在原始发布主图上，扫描提示声响起后立刻抽掉 BGM。`;
  }
  if (isCritique) {
    return `冷色发布会/产品图定格，手指停在暂停键上，出镜说“我第一反应不是兴奋，是警惕”，随后切一帧真实工作现场。`;
  }
  if (directorModel === "personal-manifesto") {
    return `先拍一个不可逆动作：改名、关门、删除、交接或离开。动作完成后停 2-3 秒，再切潘越飞正面说出发生了什么。`;
  }
  if (directorModel === "relationship-scenario") {
    return `先保留一段真实争论、沉默或犹豫，不急着解释产品；紧接提出问题的人、潘越飞反应和能改变局面的那块屏幕。`;
  }
  if (directorModel === "playable-experiment") {
    return `先给实验成品、失败/成功结果或最终选择，再切参与者的真实反应，最后抛出“这是怎么做出来的、他为什么这样选”。`;
  }
  if (directorModel === "object-documentary") {
    return `让${topicName}里的核心物件先进入画面：穿上、拿起、拆开或拉合；用一个触觉细节和一个真实用途完成第一击。`;
  }
  if (family === "interface-shift") {
    return `同一屏三格：Chrome 地址栏、AI 浏览器对话框、Google AI Mode。输入同一个问题，画面停在“还没点开网页，答案已经出来”。`;
  }
  if (family === "business-ledger") {
    return `桌上一张白纸写三个问题：谁付款、谁省钱、谁承担风险；镜头推进到${topicName}的官方/数据截图。`;
  }
  if (family === "event-proof") {
    return `先用现场大屏、人群、展台或演讲 2 秒快切，再突然静音定格，抛出这次真正值得看的问题。`;
  }
  if (family === "product-action") {
    return `把旧入口放下，比如手机反扣、电脑合上或产品放到桌面，立一个“只用它完成一件真实任务”的挑战。`;
  }
  if (family === "human-reaction") {
    return `先拍一个人真实皱眉、争论或停顿的反应，再倒叙是什么产品/机制让这个反应出现。`;
  }
  return `先拍一个具体物件、屏幕或场景特写，不讲概念，直接问：这件事到底改变了谁的选择？`;
}

function buildCoreMethod({ family, directorModel, isCritique }) {
  const common = ["证据上屏", "关键花字", "结构图收束"];
  if (directorModel === "document-forensics") return ["同页版本对照", "更新纸带", "日期章", "产品/能力双档案", "未知项留白", "原文局部放大"].join(" / ");
  if (isCritique) return ["冷色观察", "官方形象校准", "展示性/生产性分屏", ...common].join(" / ");
  if (directorModel === "personal-manifesto") return ["不可逆动作", "真实旧素材", "安静停顿", "判断大字卡", "克制拼贴"].join(" / ");
  if (directorModel === "relationship-scenario") return ["真实关系冲突", "人物反应", "产品介入", "问题-证据-反应循环", "前后对照"].join(" / ");
  if (directorModel === "playable-experiment") return ["结果先行", "可玩实验", "选择/计分/结局", "真人试玩", "结果回看"].join(" / ");
  if (directorModel === "object-documentary") return ["物件贯穿", "穿戴/拆解", "细节微距", "真实使用现场", "人物状态"].join(" / ");
  if (family === "interface-shift") return ["三屏对照", "同题实验", "网页流量仪表盘", "入口迁移动效", ...common].join(" / ");
  if (family === "business-ledger") return ["账本三问", "价格/成本图表", "顺序关系图", ...common].join(" / ");
  if (family === "event-proof") return ["现场快切", "官方素材校准", "人物反应", ...common].join(" / ");
  if (family === "product-action") return ["真实挑战", "第一视角录屏", "动作链", "结果回看", ...common].join(" / ");
  if (family === "human-reaction") return ["情境小剧场", "人反应特写", "产品介入", "前后对照", ...common].join(" / ");
  return ["问题卡片", "素材拼贴", "前后对照", ...common].join(" / ");
}

function buildRows(context) {
  const {
    topicName,
    axis,
    ending,
    family,
    directorModel,
    isCritique,
    creativeSource,
    firstShot,
    signatureScene,
    realReaction,
    evidenceChain,
    pictureContribution,
    syncStrategy,
    midsectionPayoff,
    evidenceEngine,
    editingArgument,
    performanceDirection,
    visualProposition,
    lastImage,
    endingHold,
    visualPayoff,
    topicAnchors = [],
  } = context;

  if (creativeSource === "authored-brief") {
    return [
      {
        phase: "开场",
        function: "让本题专属动作在 5 秒内发生",
        visual: firstShot,
        material: `P0 实拍标志性场面；锚点只用${topicAnchors.slice(0, 2).join("、")}，不换成通用道具。`,
        text: trimText(axis || "先让动作发生", 22),
        rhythm: "0-8 秒完成动作、反应、问题三击，保留声音母题。",
      },
      {
        phase: "铺垫",
        function: "让真实人物和现场先建立可信度",
        visual: realReaction,
        material: `连续现场 + 人物动作；证据链先露第一层：${trimText(evidenceChain, 78)}。`,
        text: "先让现场自己说话",
        rhythm: "至少保留一个 3-6 秒连续镜头，不用快切和花字填满。",
      },
      {
        phase: "转译",
        function: "让画面把表面现象翻译成真正问题",
        visual: pictureContribution,
        material: `沿同一母题完成动作或空间变化；同步规则：${trimText(syncStrategy, 88)}。`,
        text: trimText(axis || "表面是现象，真正是关系", 24),
        rhythm: "母题第二次出现并改变含义；判断前短暂降噪。",
      },
      {
        phase: "证明",
        function: "用本题可核验结果持续兑现主轴",
        visual: midsectionPayoff,
        material: `主证据：${trimText(evidenceEngine, 96)}。`,
        text: "一屏只证明一件事",
        rhythm: "每 25-35 秒兑现一次结果、关系变化或真实代价。",
      },
      {
        phase: "判断",
        function: "由潘越飞命名观众已经看见的关系",
        visual: `${editingArgument}；${performanceDirection}`,
        material: `结构画面只收束“${trimText(visualProposition, 72)}”，不替代人、现场和结果。`,
        text: trimText(visualProposition || axis || "真正改变的是关系", 24),
        rhythm: "完成一次视觉重置，让潘越飞接管判断，再放慢。",
      },
      {
        phase: "收尾",
        function: "改变开场动作的含义并完成状态判断",
        visual: lastImage,
        material: `${endingHold}；视觉兑现：${trimText(visualPayoff, 82)}。`,
        text: trimText(ending || "让最后一个动作承担结论", 26),
        rhythm: "稳定停留 6-10 秒，不新增事实、功能或通用 Logo 动画。",
      },
    ];
  }

  const openingVisual = buildHook({ topicName, family, directorModel, isCritique });
  const rows = [
    {
      phase: "开场",
      function: "把主轴变成 5 秒可见冲突",
      visual: openingVisual,
      material: "出镜实拍 + 官方图/产品/屏幕录制；没有产品就用发布会截图或桌面道具替代。",
      text: isCritique ? "不是震撼，是警惕" : "先别急着下结论",
      rhythm: "0-8 秒三击：结果/动作 -> 人物反应 -> 核心问题",
    },
    {
      phase: "铺垫",
      function: "交代事实边界，避免空口判断",
      visual:
        directorModel === "document-forensics"
          ? "同一官方页面先展示原始发布日期和承诺，再让更新纸带从画外进入；所有事实都在页面原位置放大，不另做信息墙。"
          : directorModel === "personal-manifesto"
          ? "用真实旧照片、旧视频、账号/组织变化和现场原声交代发生了什么，通用象征素材只做补充。"
          : directorModel === "relationship-scenario"
            ? "保留一段 3-6 秒连续关系场景，让观众看清谁在担心什么，再让产品或数据进入。"
            : directorModel === "object-documentary"
              ? "从物件全貌切到一个细节，再切真实使用者或工作现场；一个细节只解释一个价值。"
              : directorModel === "playable-experiment"
                ? "交代实验规则、参与者和代价，用选择题、计分或结果卡建立观看任务。"
                : "官方公告、客户素材、数据来源和现场素材依次上屏；来源角标只保留机构名和日期。",
      material: "官网/公告截图、发布会片段、客户 B-roll、媒体图表；每个数字保留来源备份。",
      text: "先看能确认的事实",
      rhythm: "8-20 秒建立真实空间，至少留一个 3-6 秒连续镜头",
    },
    {
      phase: "转译",
      function: isCritique ? "把情绪翻译成产品问题" : "把功能/事件翻译成用户问题",
      visual: directorModel === "document-forensics"
        ? "把原始承诺拆成‘产品名’和‘底层能力’两组标签；更新出现后只移动有原文依据的标签，官方没解释的原因留一个空格。"
        : isCritique
          ? "左右分屏：左边是舞台、海报、炫技画面；右边是真实工作流、交付现场、客户任务清单。"
          : "用一张“表面问题/真正问题”卡片转场，随后接一个真实操作、用户反应或业务流程。",
      material: "分屏模板 + 实拍动作 + 录屏；能拍人就拍人，不能拍人就拍手、屏幕和现场物件。",
      text: trimText(axis || "表面是功能，真正是选择", 22),
      rhythm: "完成第一轮问题 -> 证据 -> 反应，不连续堆两段解释",
    },
    {
      phase: "证明",
      function: "用账本、数据或动作结果证明观点",
      visual:
        directorModel === "document-forensics"
          ? "时间线只放四个可核验节点：原始发布、生产测试、官方更新、公司机器人规模；每到一站给原文或日期章，不解释停用原因。"
          : family === "business-ledger" || isCritique
          ? "画一张四格账本：效率、成本、稳定交付、ROI；每格只放一个数字、案例或截图。"
          : family === "interface-shift"
            ? "做同题实验：传统搜索需要点开网页，AI 浏览器直接给答案和下一步动作；旁边叠一张发布者流量曲线。"
          : "连续动作链：提出任务 -> 操作产品/工具 -> 屏幕返回结果 -> 人做出下一步决定。",
      material: "数据图表、录屏、聊天/会议/工单截图、客户案例；敏感信息打码。",
      text: "客户只为结果买单",
      rhythm: "每 25-35 秒兑现一个结果或人物反应；一屏只证明一件事",
    },
    {
      phase: "判断",
      function: "上升到行业、组织或平台层判断",
      visual:
        directorModel === "document-forensics"
          ? "工作台分成‘产品退出’与‘能力留存’两格；把事实卡逐张归位，镜头最后停在没有证据填写的‘原因’空格。"
          : family === "interface-shift"
          ? "画入口迁移图：搜索框 -> AI 答案框 -> 代理任务队列；网页从主画面退到素材层。"
          : family === "event-proof"
          ? "现场画面抽象成三层结构图：产品、生态、商业化；镜头从热闹拉回结构。"
          : "用时间线或节点图把公司、用户、客户、资本/平台的激励关系串起来。",
      material: "简单动效图、logo/角色卡、现场空镜；避免堆满文字。",
      text: isCritique ? "展示性不等于生产性" : "真正改变的是关系",
      rhythm: "每 45-60 秒更换场景或视觉语法，让潘越飞重新接管判断",
    },
    {
      phase: "收尾",
      function: "用状态判断句回扣第一镜头",
      visual:
        directorModel === "document-forensics"
          ? "把产品名牌收入带日期的档案盒；被官方明确保留的能力卡仍留在工作台，最后一个扫描确认声后保持安静。"
          : isCritique || /真正/.test(ending)
          ? "回到第一镜头的产品/屏幕，但这次不看表演，而看它是否接过真实任务；画面降噪，留一句判断。"
          : "回到开场道具或人物反应，前后对照：开始的问题有没有被解决。",
      material: "同一机位复拍 + 黑底白字/冷静字幕；结尾不再新增信息。",
      text: trimText(ending || "真正的未来，是它完成一份真实工作", 24),
      rhythm: "稳定停留 6-10 秒，不再新增事实、功能或 Logo",
    },
  ];

  return rows;
}

function buildAssetPriority(context) {
  const {
    family,
    directorModel,
    isCritique,
    platforms,
    creativeSource,
    firstShot,
    signatureScene,
    realReaction,
    screenReadability,
    evidenceChain,
    midsectionPayoff,
    soundMotif,
    visualAxis,
  } = context;
  if (creativeSource === "authored-brief") {
    return {
      p0: [
        `第一镜头完整动作：${firstShot}`,
        `标志性场面：${signatureScene}`,
        `真实人物/现场：${realReaction}`,
        `关键屏幕/证据：${screenReadability}`,
      ],
      p1: [
        `官方/客户证据链：${evidenceChain}`,
        `中段兑现所需素材：${midsectionPayoff}`,
        `声音母题所需原声：${soundMotif}`,
      ],
      p2: [
        `围绕“${visualAxis}”制作的轻动效或结构图`,
        "无法取得的远景/历史素材只作补充，不替代 P0 真实动作",
        "平台封面需要的本题首帧图",
      ],
      boundary: `${platforms || "视频号"}优先保证 9:16 可读；画面设计按短视频工作室能力执行，实拍、录屏、截图和轻动效优先，不依赖大制作。`,
    };
  }

  const p0 = [
    "潘越飞出镜 1 个固定机位",
    "桌面/办公室/现场其中一个真实空间",
    "屏幕录制或手机录屏",
    "至少 1 个真实人物反应、现场原声或真实操作结果",
  ];
  if (family === "product-action") p0.push("产品上手动作：拿起、打开、发问、返回结果");
  if (family === "interface-shift") p0.push("同题三屏录屏：传统浏览器、AI 浏览器、AI 搜索/AI Mode");
  if (family === "human-reaction") p0.push("至少 1 个真人反应：同事、家人、客户或现场观众");
  if (directorModel === "document-forensics") p0.push("同一官方页面的原始内容和更新原文、发布日期/更新时间、打印长页、更新纸带、产品/能力双档案和日期章");
  if (isCritique) p0.push("官方产品形象或发布会画面校准");
  if (directorModel === "personal-manifesto") p0.push("不可逆动作 + 真实旧照片/旧视频/账号变化");
  if (directorModel === "object-documentary") p0.push("核心物件全貌、3 个细节微距和 1 个真实使用现场");
  if (directorModel === "playable-experiment") p0.push("实验成品/规则/结果 + 参与者选择前后反应");
  if (directorModel === "relationship-scenario") p0.push("关系冲突前后各 1 个连续场景");

  const p1 = ["官网/公告/客户素材", "发布会或活动 B-roll", "关键数据截图", "可打码的聊天/工单/会议画面"];
  const p2 = ["历史素材", "新闻截图", "简单结构动效", "手写白板/纸面账本", "平台封面需要的首帧图"];
  const boundary = `${platforms || "视频号"}优先保证 9:16 可读；画面设计按短视频工作室能力执行，实拍、录屏、截图和轻动效优先，不依赖大制作。`;

  return { p0, p1, p2, boundary };
}

function buildEmotionTone({ family, directorModel, isCritique }) {
  if (directorModel === "document-forensics") return "像发现一条被忽略的证据：开场有刺，中段极度克制，结尾不幸灾乐祸。让一次版本变化带出产业成熟，而不是把停用剪成翻车爽片。";
  if (isCritique) return "冷静、克制、有警惕感；画面压低饱和度，用暂停、分屏和真实工作现场制造不安。";
  if (directorModel === "personal-manifesto") return "冷静但不冷漠；用真实失去和安静停顿积累情绪，只在判断处提高视觉冲击。";
  if (directorModel === "relationship-scenario") return "有人味，有冲突也有松弛；先让关系成立，再让产品进入。";
  if (directorModel === "playable-experiment") return "好奇中带压力；让选择和代价推动节奏，最后落到人的清醒。";
  if (directorModel === "object-documentary") return "从触觉好奇进入，逐步走向尊重和庄重；不靠煽情滤镜。";
  if (family === "interface-shift") return "冷静但有压迫感；不是兴奋炫技，而是让观众看到入口正在悄悄换位。";
  if (family === "business-ledger") return "冷静、账本感、判断感；少热闹，多数字、顺序和责任。";
  if (family === "event-proof") return "先热闹后冷静；先给现场声量，再抽离成证据链。";
  if (family === "product-action") return "轻快、有实验感；用动作结果带出判断。";
  if (family === "human-reaction") return "有人味，有停顿和反应；让关系变化先被看见。";
  return "冷静解释，但第一镜头必须有具体物件或屏幕。";
}

function buildSyncStrategy({ axis, family, directorModel, isCritique }) {
  const axisText = trimText(axis || "核心观点", 46);
  if (directorModel === "document-forensics") return `每推进一次“${axisText}”，画面都必须发生一次有证据支撑的状态变化：覆盖旧口径、移动产品名牌、保留能力卡或让未知原因保持空白。`;
  if (isCritique) return `每说一次“${axisText}”，画面都要从舞台/宣传画面切回真实工作流，证明不适感来自能力错位。`;
  if (directorModel === "playable-experiment") return `每一层观点都要变成一次选择、一个结果或一位参与者的反应，让观众先玩到代价，再听判断。`;
  if (directorModel === "object-documentary") return `每一个抽象价值都绑定一个物件细节和真实使用场景；一个细节只证明一个价值。`;
  if (directorModel === "relationship-scenario") return `每个功能先对应一个具体人物的问题，再用屏幕证据和前后反应证明关系发生了变化。`;
  if (directorModel === "personal-manifesto") return `每个判断先回到一段真实旧素材或不可逆动作，再由潘越飞接管解释；通用隐喻不能替代个人证据。`;
  if (family === "interface-shift") return `每一层观点都用一次屏幕对照证明：传统搜索要点开网页，AI 入口先给答案，再把网页变成来源。`;
  if (family === "business-ledger") return `每个判断都对应一个账本格：谁省时间、谁少流量、谁承担成本、谁控制入口。`;
  if (family === "event-proof") return `先让现场热闹抓眼，再用数据截图和结构图把热闹翻译成商业判断。`;
  if (family === "product-action") return `观点不单独说，必须嵌进一次真实任务：提出任务、操作产品、返回结果、做决定。`;
  return `每个抽象判断后面补一个证据形态：屏幕、数据、物件、人物反应或结构图。`;
}

function buildWritingConstraint({ family, directorModel }) {
  if (directorModel === "document-forensics") return "先写那行后续更新怎样改变原始承诺，再写产品与能力的分离；每一段判断必须落到日期、原文或标签状态，官方没说的原因不能脑补。";
  if (directorModel === "playable-experiment") return "先写实验规则、选择和代价，再写产品如何完成；每段解释后必须兑现结果或真人反应。";
  if (directorModel === "object-documentary") return "让核心物件贯穿全文；每个功能只绑定一个细节、一个动作和一个价值，不平铺参数。";
  if (directorModel === "relationship-scenario") return "先写人物为什么争论、犹豫或担心，再让产品逐个回答；功能段必须回到人物反应。";
  if (directorModel === "personal-manifesto") return "从不可逆动作和真实代价写起；判断必须由个人经历托住，不用通用趋势替代自我暴露。";
  if (family === "interface-shift") return "开头必须从屏幕实验进入，不从行业趋势进入；全文避免纯概念词堆叠，用“入口、网页、答案、流量”四个可见物推动。";
  if (family === "business-ledger") return "写作时先想画面里的账本，再写判断；不要只写情绪或趋势。";
  if (family === "event-proof") return "写作时先给现场声量，再立刻降噪抽离；不要写成发布会复盘。";
  if (family === "product-action") return "功能点必须服务一条动作链，不能排队罗列。";
  return "每段口播都要能被一个镜头承接，不能留下无画面抽象段。";
}

function formatCreativeRouteRows(routes) {
  return routes.map(
    (route) =>
      `| ${escapeCell(route.label)} | ${escapeCell(route.concept)} | ${escapeCell(route.signature)} | ${escapeCell(route.emotion)} | ${escapeCell(route.evidence)} | ${escapeCell(route.sound)} | ${escapeCell(route.feasibility)} | ${route.score} |`,
  );
}

function buildBeatRows(context) {
  return [
    {
      phase: "开场",
      spoken: "不交代行业背景，先让核心矛盾发生。",
      action: context.signatureScene,
      emotion: "惊讶/不适/好奇被具体动作触发。",
      evidence: "主证据先露结果，不一次解释完。",
      sound: "声音母题第一次出现，随后留半秒空白。",
      transition: "用动作结果或声音桥进入事实，不用通用快切。",
    },
    {
      phase: "铺垫",
      spoken: "只补观众理解这次行动所需的事实和人物处境。",
      action: "保留一个 3-6 秒连续真实场景，让空间、人物和物件关系成立。",
      emotion: "从抓眼转为相信这件事真的发生。",
      evidence: "官方/数据只上最必要的一条，人物和现场优先。",
      sound: "现场原声接管，BGM 降到背景。",
      transition: "同一动作或同一问题连接下一段。",
    },
    {
      phase: "转译",
      spoken: "把表面现象翻译成产品、关系或商业问题。",
      action: context.pictureContribution,
      emotion: "观众从看热闹转为意识到真正问题。",
      evidence: "贯穿母题第二次出现，并因新证据改变含义。",
      sound: "在判断转折处短暂静音，不靠重音效喊结论。",
      transition: "反应先于答案，或承诺硬切真实任务。",
    },
    {
      phase: "证明",
      spoken: "只解释能够改变选择、成本、效率或交付的机制。",
      action: context.midsectionPayoff,
      emotion: "持续兑现，不进入说明书平台期。",
      evidence: context.evidenceEngine,
      sound: "母题声与操作/物件/环境原声叠加。",
      transition: "按因果切：动作 -> 结果 -> 人的反应 -> 判断。",
    },
    {
      phase: "判断",
      spoken: "由潘越飞命名观众已经看见的关系，完成商业或产业抬升。",
      action: "潘越飞回到画面完成一个新的核对、移动或取舍动作，不站着复述。",
      emotion: "从体验转为冷静、明确的判断。",
      evidence: "结构画面只收束关系，不替代人、现场和结果。",
      sound: "BGM 收窄，保留一句判断前的呼吸。",
      transition: "回扣开场构图或动作，准备视觉兑现。",
    },
    {
      phase: "收尾",
      spoken: "状态判断句收束，不再添加功能和新事实。",
      action: context.lastImage,
      emotion: "让判断停在人、工作或真实代价上。",
      evidence: context.visualPayoff,
      sound: "母题最后一次出现后只留现场声。",
      transition: "编辑性结尾先完成；商单 CTA 如需保留，隔一个呼吸另做尾卡。",
    },
  ];
}

function formatBeatRows(context) {
  return buildBeatRows(context).map(
    (row) =>
      `| ${escapeCell(row.phase)} | ${escapeCell(row.spoken)} | ${escapeCell(row.action)} | ${escapeCell(row.emotion)} | ${escapeCell(row.evidence)} | ${escapeCell(row.sound)} | ${escapeCell(row.transition)} |`,
  );
}

function formatAuthoredAudit(context) {
  if (context.creativeSource !== "authored-brief") return [];
  return [
    `【风格执行】`,
    `- 本题姿态：${context.styleExecution.stance}`,
    `- 前 5 秒抓法：${context.styleExecution.hook}`,
    `- 情绪曲线：${context.styleExecution.emotionArc}`,
    `- 幽默来源：${context.styleExecution.humorSource}`,
    `- 价值落点：${context.styleExecution.valueLanding}`,
    `- 风格偏离风险：${context.styleExecution.driftRisk}`,
    ``,
    `【原创性审计】`,
    `- 本题视觉锚点：${context.topicAnchors.join("；")}`,
    `- 母题来源：${context.motifOrigin}`,
    context.scene ? `- 场面来源与揭晓：${context.scene.source}；${context.scene.availability}；${context.scene.reveal}；替代：${context.scene.fallback}` : `- 三路发动机差异：${context.originality.routeDifference}`,
    `- 移植测试：${context.originality.transplantTest}`,
    `- 近作表层去重：${context.originality.surfaceDedup}`,
    `- 模板碰撞：${context.originality.templateCollision}`,
    `- 审计结论：${context.originality.conclusion}`,
    ``,
  ];
}

function formatPrewriteSection(context) {
  const routeRows = formatCreativeRouteRows(context.creativeRoutes);
  const beatRows = formatBeatRows(context);
  return [
    `## 画面设计`,
    ``,
    `【主创总控】`,
    `- 观众最终感受：${context.audienceFeeling}`,
    `- 核心矛盾：${context.coreConflict}`,
    `- 画面比口播多说什么：${context.pictureContribution}`,
    `- 标志性场面：${context.signatureScene}`,
    `- 贯穿母题：${context.recurringMotif}`,
    `- 最后一个画面：${context.lastImage}`,
    `- 核心证据发动机：${context.evidenceEngine}`,
    `- 被淘汰的套路：${context.rejectedCliches}`,
    ``,
    context.scene ? `【强场面直入】` : `【创意发散】`,
    ``,
    `| 路线 | 核心构想 | 标志性场面 | 情绪路径 | 证据发动机 | 声音/美术 | 可执行性 | 初选分 |`,
    `| --- | --- | --- | --- | --- | --- | --- | ---: |`,
    ...routeRows,
    ``,
    `【创意决策】`,
    `- 主路线：${context.creativeDecision.selectedRouteLabel}`,
    `- 选择理由：${context.creativeDecision.reason}`,
    context.scene ? "" : `- 辅助路线：${context.creativeDecision.auxiliaryRouteLabel}，只能补一层，不得抢主线。`,
    context.scene ? "" : `- 未选原因：${context.creativeDecision.notSelected}`,
    `- 近作去重：${context.creativeDecision.dedup}`,
    ``,
    ...formatAuthoredAudit(context),
    `【编导前置】`,
    `- 导演模型：${context.directorModelLabel}`,
    `- 可视命题：${context.visualProposition}`,
    `- 画面母题：${context.visualAxis}`,
    `- 情绪调性：${context.emotionTone}`,
    `- 情绪曲线：${context.emotionArc}`,
    `- 第一镜头候选：${context.firstShot}`,
    `- 三层证据链：${context.evidenceChain}`,
    `- 观点-画面同步：${context.syncStrategy}`,
    `- 写作约束：${context.writingConstraint}`,
    ``,
    `【成片蓝图】`,
    `- 视觉语法：${context.visualGrammar}`,
    `- 美术世界：${context.artWorld}`,
    `- 表演调度：${context.performanceDirection}`,
    `- 版式策略：${context.layoutStrategy}`,
    `- 剪辑节拍：${context.editRhythm}`,
    `- 剪辑论证：${context.editingArgument}`,
    `- 真人反应：${context.realReaction}`,
    `- 屏幕可读性：${context.screenReadability}`,
    `- 声音策略：${context.soundDirection}`,
    `- 声音母题：${context.soundMotif}`,
    `- 收尾停顿：${context.endingHold}`,
    `- 视觉兑现：${context.visualPayoff}`,
    `- 中段兑现：${context.midsectionPayoff}`,
    `- 对外括号策略：${context.bracketPolicy}`,
    ``,
    `- 视觉主轴：`,
    `- 第一镜头：`,
    `- 核心拍法：${context.coreMethod}`,
    `- 素材优先级：P0 先拍第一镜头和证据屏幕，P1 找官方/客户素材，P2 用结构图补逻辑。`,
    `- 制作边界：${context.platforms || "视频号"}优先保证 9:16 可读；先保证观点和画面同步，不先追求大制作。`,
    ``,
    `【共创节拍表】`,
    ``,
    `| 段落 | 口播任务 | 可见动作 | 情绪变化 | 证据 | 声音 | 转场 |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
    ...beatRows,
    ``,
    `【分镜表】`,
    ``,
    `| 段落 | 口播功能 | 画面设计 | 拍摄/素材 | 花字 | 情绪/节拍 |`,
    `| --- | --- | --- | --- | --- | --- |`,
    `| 开场 |  |  |  |  |  |`,
    `| 铺垫 |  |  |  |  |  |`,
    `| 转译 |  |  |  |  |  |`,
    `| 证明 |  |  |  |  |  |`,
    `| 判断 |  |  |  |  |  |`,
    `| 收尾 |  |  |  |  |  |`,
    ``,
    `【素材缺口】`,
    `- P0 必拍：`,
    `- P1 可找：`,
    `- P2 可替代：`,
    ``,
  ].join("\n");
}

function formatVisualSection(context) {
  const rows = buildRows(context);
  const assets = buildAssetPriority(context);
  const routeRows = formatCreativeRouteRows(context.creativeRoutes);
  const beatRows = formatBeatRows(context);
  const table = rows.map(
    (row) =>
      `| ${escapeCell(row.phase)} | ${escapeCell(row.function)} | ${escapeCell(row.visual)} | ${escapeCell(row.material)} | ${escapeCell(row.text)} | ${escapeCell(row.rhythm)} |`,
  );

  return [
    `## 画面设计`,
    ``,
    `【主创总控】`,
    `- 观众最终感受：${context.audienceFeeling}`,
    `- 核心矛盾：${context.coreConflict}`,
    `- 画面比口播多说什么：${context.pictureContribution}`,
    `- 标志性场面：${context.signatureScene}`,
    `- 贯穿母题：${context.recurringMotif}`,
    `- 最后一个画面：${context.lastImage}`,
    `- 核心证据发动机：${context.evidenceEngine}`,
    `- 被淘汰的套路：${context.rejectedCliches}`,
    ``,
    context.scene ? `【强场面直入】` : `【创意发散】`,
    ``,
    `| 路线 | 核心构想 | 标志性场面 | 情绪路径 | 证据发动机 | 声音/美术 | 可执行性 | 初选分 |`,
    `| --- | --- | --- | --- | --- | --- | --- | ---: |`,
    ...routeRows,
    ``,
    `【创意决策】`,
    `- 主路线：${context.creativeDecision.selectedRouteLabel}`,
    `- 选择理由：${context.creativeDecision.reason}`,
    context.scene ? "" : `- 辅助路线：${context.creativeDecision.auxiliaryRouteLabel}，只能补一层，不得抢主线。`,
    context.scene ? "" : `- 未选原因：${context.creativeDecision.notSelected}`,
    `- 近作去重：${context.creativeDecision.dedup}`,
    ``,
    ...formatAuthoredAudit(context),
    `【编导前置】`,
    `- 导演模型：${context.directorModelLabel}`,
    `- 可视命题：${context.visualProposition}`,
    `- 画面母题：${context.visualAxis}`,
    `- 情绪调性：${context.emotionTone || buildEmotionTone(context)}`,
    `- 情绪曲线：${context.emotionArc}`,
    `- 第一镜头候选：${context.firstShot}`,
    `- 三层证据链：${context.evidenceChain}`,
    `- 观点-画面同步：${context.syncStrategy || buildSyncStrategy(context)}`,
    `- 写作约束：${context.writingConstraint || buildWritingConstraint(context)}`,
    ``,
    `【成片蓝图】`,
    `- 视觉语法：${context.visualGrammar}`,
    `- 美术世界：${context.artWorld}`,
    `- 表演调度：${context.performanceDirection}`,
    `- 版式策略：${context.layoutStrategy}`,
    `- 剪辑节拍：${context.editRhythm}`,
    `- 剪辑论证：${context.editingArgument}`,
    `- 真人反应：${context.realReaction}`,
    `- 屏幕可读性：${context.screenReadability}`,
    `- 声音策略：${context.soundDirection}`,
    `- 声音母题：${context.soundMotif}`,
    `- 收尾停顿：${context.endingHold}`,
    `- 视觉兑现：${context.visualPayoff}`,
    `- 中段兑现：${context.midsectionPayoff}`,
    `- 对外括号策略：${context.bracketPolicy}`,
    ``,
    `- 视觉主轴：${context.visualAxis}`,
    `- 第一镜头：${context.firstShot}`,
    `- 核心拍法：${context.coreMethod}`,
    `- 素材优先级：P0 实拍/录屏先成立，P1 官方/客户素材做证据，P2 历史素材/轻动效补结构。`,
    `- 制作边界：${assets.boundary}`,
    ``,
    `【共创节拍表】`,
    ``,
    `| 段落 | 口播任务 | 可见动作 | 情绪变化 | 证据 | 声音 | 转场 |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
    ...beatRows,
    ``,
    `【分镜表】`,
    ``,
    `| 段落 | 口播功能 | 画面设计 | 拍摄/素材 | 花字 | 情绪/节拍 |`,
    `| --- | --- | --- | --- | --- | --- |`,
    ...table,
    ``,
    `【素材缺口】`,
    `- P0 必拍：${assets.p0.join("；")}。`,
    `- P1 可找：${assets.p1.join("；")}。`,
    `- P2 可替代：${assets.p2.join("；")}。`,
    ``,
  ].join("\n");
}

function replaceVisual(workbench, visualSection) {
  const section = `${visualSection.trimEnd()}\n`;
  const pattern = /## 画面设计\s*[\s\S]*?(?=\n## 审核)/;
  if (pattern.test(workbench)) return workbench.replace(pattern, section);
  if (!workbench.includes("\n## 审核")) throw new Error("工作台缺少 ## 审核 区块，不能插入画面设计。");
  return workbench.replace("\n## 审核", `\n${section}\n## 审核`);
}

function updateOnePageStatus(markdown) {
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：编导画面设计已生成，等待审核")
    .replace(/- 下一步：.*/, "- 下一步：审核模块同时检查事实边界、文案节奏和画面可拍性。")
    .replace(/- 最大风险：.*/, "- 最大风险：发布前仍需确认 P0/P1 素材是否可取得。");
}

function updatePrewriteStatus(markdown) {
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：编导前置已生成，等待主笔带着画面写稿")
    .replace(/- 下一步：.*/, "- 下一步：主笔根据主轴、事实边界和编导前置写第一版终稿。")
    .replace(/- 最大风险：.*/, "- 最大风险：写稿时不能把编导前置退化成后置括号备注。");
}

function updateStyleExecution(markdown, context) {
  if (context.creativeSource !== "authored-brief") return markdown;
  return markdown
    .replace(/- 本题姿态：.*/, `- 本题姿态：${context.styleExecution.stance}`)
    .replace(/- 前 5 秒抓法：.*/, `- 前 5 秒抓法：${context.styleExecution.hook}`)
    .replace(/- 情绪曲线：.*/, `- 情绪曲线：${context.styleExecution.emotionArc}`)
    .replace(/- 幽默来源：.*/, `- 幽默来源：${context.styleExecution.humorSource}`)
    .replace(/- 价值落点：.*/, `- 价值落点：${context.styleExecution.valueLanding}`)
    .replace(/- 风格偏离风险：.*/, `- 风格偏离风险：${context.styleExecution.driftRisk}`);
}

function buildDirectorContext({ workbench, status }) {
  const task = extractTaskInfo(workbench);
  const editorSection = extractSection(workbench, "主编判断", "情报雷达");
  const radarSection = extractSection(
    workbench,
    "情报雷达",
    workbench.includes("\n## 外部雷达")
      ? "外部雷达"
      : workbench.includes("\n## 方案大纲")
        ? "方案大纲"
        : "主笔",
  );
  const axis = extractLineValue(editorSection, "一句话主轴");
  const angle = extractLineValue(editorSection, "切入角度");
  const ending = extractLineValue(editorSection, "结尾判断");
  const topicName = displayTopicName(task.topic || status.topic || "");
  const combined = `${task.topic}\n${axis}\n${angle}\n${ending}\n${radarSection}`;
  const family = chooseVisualFamily(combined);
  const isCritique = isTechCritiqueLike(combined);
  const directorModel = chooseDirectorModel(combined, family, isCritique);
  const visualAxis = buildVisualAxis({ topicName, axis, family, isCritique });
  const firstShot = buildHook({ topicName, family, directorModel, isCritique });
  const coreMethod = buildCoreMethod({ family, directorModel, isCritique });
  const creative = buildCreativeRoutes({ topicName, axis, directorModel, isCritique });
  const creativeDecision = buildCreativeDecision({
    selectedRoute: creative.selectedRoute,
    routes: creative.routes,
    directorModel,
  });
  return {
    task,
    creativeSource: "legacy-auto-template",
    topicName,
    axis,
    angle,
    ending,
    family,
    directorModel,
    directorModelLabel: directorModelLabel(directorModel),
    isCritique,
    selectedCreativeRoute: creative.selectedRoute,
    creativeRoutes: creative.routes,
    creativeDecision,
    audienceFeeling: buildAudienceFeeling({ directorModel, isCritique }),
    coreConflict: buildCoreConflict({ topicName, axis, directorModel, isCritique }),
    pictureContribution: buildPictureContribution({ directorModel, isCritique }),
    signatureScene: buildSignatureScene({ topicName, axis, directorModel, isCritique }),
    recurringMotif: buildRecurringMotif({ topicName, directorModel, isCritique }),
    lastImage: buildLastImage({ topicName, directorModel, isCritique }),
    evidenceEngine: buildEvidenceEngine({ topicName, directorModel }),
    rejectedCliches: creativeDecision.rejectedCliches,
    visualProposition: buildVisualProposition({ topicName, axis, directorModel, isCritique }),
    visualAxis,
    firstShot,
    coreMethod,
    emotionTone: buildEmotionTone({ family, directorModel, isCritique }),
    emotionArc: buildEmotionArc({ directorModel, isCritique }),
    evidenceChain: buildEvidenceChain({ directorModel, topicName }),
    visualGrammar: buildVisualGrammar({ directorModel, isCritique }),
    artWorld: buildArtWorld({ directorModel, isCritique }),
    performanceDirection: buildPerformanceDirection({ directorModel }),
    layoutStrategy: buildLayoutStrategy({ directorModel }),
    editRhythm: buildEditRhythm({ directorModel }),
    editingArgument: buildEditingArgument({ directorModel, isCritique }),
    realReaction: buildRealReaction({ directorModel }),
    screenReadability: buildScreenReadability(),
    soundDirection: buildSoundDirection({ directorModel }),
    soundMotif: buildSoundMotif({ directorModel, isCritique }),
    endingHold: buildEndingHold({ directorModel }),
    visualPayoff: buildVisualPayoff({ directorModel, isCritique }),
    midsectionPayoff: buildMidsectionPayoff({ directorModel }),
    bracketPolicy: buildBracketPolicy(),
    syncStrategy: buildSyncStrategy({ axis, family, directorModel, isCritique }),
    writingConstraint: buildWritingConstraint({ family, directorModel }),
    platforms: task.platforms,
  };
}

function resolveDirectorContext({ workbench, status, args }) {
  const base = buildDirectorContext({ workbench, status });
  const profile = status.agent_profile || "legacy-pre-video";
  if (profile !== "current") return { context: base, profile, creativeBriefFile: "" };

  const input = args.creativeBrief || status.creative_brief_file || "";
  if (!input) {
    throw new Error(
      "current Agent 禁止用关键词模板自动生成画面。请先按 templates/creative-brief.example.json 完成本题创意简报，再加 --creative-brief <文件>。",
    );
  }
  const loaded = loadCreativeBrief(input, process.cwd());
  const validation = validateCreativeBrief(loaded.brief, base.task.topic);
  if (!validation.ok) {
    throw new Error(`创意简报未通过原创性校验：\n- ${validation.errors.join("\n- ")}`);
  }
  return {
    context: applyCreativeBrief(base, loaded.brief, validation),
    profile,
    creativeBriefFile: loaded.filePath,
  };
}

function generatePrewrite(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (
    (status.agent_profile || "legacy-pre-video") === "current" &&
    status.outline_gate_required &&
    (!status.outline_selected || status.outline_revisit_required)
  ) {
    throw new Error("方案大纲尚未选择或已因新反馈失效。请先运行 outline.mjs propose/select，再进入编导前置。");
  }
  const existing = extractSection(workbench, "画面设计", "审核");
  if (/画面母题：\S/.test(existing) && args.write && !args.force) {
    throw new Error("工作台已有编导前置；如需覆盖，请加 --force。");
  }
  const resolved = resolveDirectorContext({ workbench, status, args });
  const context = resolved.context;
  if (!context.axis) throw new Error("主编还没有锁定主轴，不能生成编导前置。");
  const section = formatPrewriteSection(context);
  const updatedWorkbench = updateStyleExecution(updatePrewriteStatus(replaceVisual(workbench, section)), context);
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: "writer_pending",
      next_action: "主笔根据主轴、事实边界和编导前置写第一版终稿。",
      director_prewrite_ready: true,
      agent_profile: resolved.profile,
      creative_source: context.creativeSource,
      creative_brief_file: resolved.creativeBriefFile,
      originality_audit_passed: context.creativeSource === "authored-brief",
      visual_family: context.family,
      director_model: context.directorModel,
      director_model_label: context.directorModelLabel,
      creative_route: context.selectedCreativeRoute,
      creative_route_label: context.creativeDecision.selectedRouteLabel,
      signature_scene: context.signatureScene,
      recurring_motif: context.recurringMotif,
      visual_blueprint_ready: true,
      emotion_arc: context.emotionArc,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    phase: "prewrite",
    family: context.family,
    director_model: context.directorModel,
    director_model_label: context.directorModelLabel,
    creative_route: context.selectedCreativeRoute,
    creative_route_label: context.creativeDecision.selectedRouteLabel,
    creative_route_scores: Object.fromEntries(context.creativeRoutes.map((route) => [route.id, route.score])),
    agent_profile: resolved.profile,
    creative_source: context.creativeSource,
    creative_brief_file: resolved.creativeBriefFile,
    originality_audit_passed: context.creativeSource === "authored-brief",
    is_critique: context.isCritique,
    signature_scene: context.signatureScene,
    recurring_motif: context.recurringMotif,
    last_image: context.lastImage,
    evidence_engine: context.evidenceEngine,
    visual_proposition: context.visualProposition,
    visual_axis: context.visualAxis,
    first_shot: context.firstShot,
    emotion_tone: context.emotionTone,
    emotion_arc: context.emotionArc,
    edit_rhythm: context.editRhythm,
    sync_strategy: context.syncStrategy,
    section,
  };
}

function generateVisual(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.publish_ready) throw new Error("该任务已经进入发布状态，不建议再自动生成画面设计。");
  if (
    (status.agent_profile || "legacy-pre-video") === "current" &&
    status.outline_gate_required &&
    (!status.outline_selected || status.outline_revisit_required)
  ) {
    throw new Error("方案大纲尚未选择或已因新反馈失效。请先运行 outline.mjs propose/select，再进入编导。");
  }

  const script = extractFinalScript(workbench);
  if (script.length < 80) throw new Error("工作台还没有完整终稿，不能生成画面设计。");

  const existing = extractSection(workbench, "画面设计", "审核");
  if (visualComplete(existing) && args.write && !args.force) {
    throw new Error("工作台已有画面设计；如需覆盖，请加 --force。");
  }

  const resolved = resolveDirectorContext({ workbench, status, args });
  const context = resolved.context;
  const paragraphs = splitParagraphs(script);
  const visualSection = formatVisualSection({
    ...context,
    paragraphs,
  });
  const updatedWorkbench = updateStyleExecution(updateOnePageStatus(replaceVisual(workbench, visualSection)), context);
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: "review_pending",
      next_action: "审核模块同时检查事实边界、文案节奏和画面可拍性。",
      visual_design_ready: true,
      agent_profile: resolved.profile,
      creative_source: context.creativeSource,
      creative_brief_file: resolved.creativeBriefFile,
      originality_audit_passed: context.creativeSource === "authored-brief",
      visual_family: context.family,
      director_model: context.directorModel,
      director_model_label: context.directorModelLabel,
      creative_route: context.selectedCreativeRoute,
      creative_route_label: context.creativeDecision.selectedRouteLabel,
      signature_scene: context.signatureScene,
      recurring_motif: context.recurringMotif,
      visual_blueprint_ready: true,
      emotion_arc: context.emotionArc,
      visual_rows: 6,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    agent_profile: resolved.profile,
    creative_source: context.creativeSource,
    creative_brief_file: resolved.creativeBriefFile,
    originality_audit_passed: context.creativeSource === "authored-brief",
    family: context.family,
    director_model: context.directorModel,
    director_model_label: context.directorModelLabel,
    creative_route: context.selectedCreativeRoute,
    creative_route_label: context.creativeDecision.selectedRouteLabel,
    creative_route_scores: Object.fromEntries(context.creativeRoutes.map((route) => [route.id, route.score])),
    is_critique: context.isCritique,
    signature_scene: context.signatureScene,
    recurring_motif: context.recurringMotif,
    last_image: context.lastImage,
    visual_proposition: context.visualProposition,
    visual_axis: context.visualAxis,
    first_shot: context.firstShot,
    emotion_arc: context.emotionArc,
    edit_rhythm: context.editRhythm,
    rows: 6,
    section: visualSection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}${result.phase === "prewrite" ? "编导前置" : "画面设计"}：${result.run_id}`);
  console.log(`视觉类型：${result.family}`);
  if (result.creative_route_label) console.log(`主创路线：${result.creative_route_label}`);
  console.log(`导演模型：${result.director_model_label || result.director_model}`);
  if (result.signature_scene) console.log(`标志性场面：${result.signature_scene}`);
  if (result.visual_proposition) console.log(`可视命题：${result.visual_proposition}`);
  console.log(`视觉主轴：${result.visual_axis}`);
  console.log(`第一镜头：${result.first_shot}`);
  if (result.emotion_tone) console.log(`情绪调性：${result.emotion_tone}`);
  if (result.emotion_arc) console.log(`情绪曲线：${result.emotion_arc}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.section);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = args.prewrite ? generatePrewrite(args) : generateVisual(args);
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
