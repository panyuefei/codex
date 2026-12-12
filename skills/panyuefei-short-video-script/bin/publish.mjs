#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isOrganizationCommentary } from "../lib/content-theme.mjs";
import { extractFinalScript } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/publish.mjs [任务目录或 run_id] [选项]

常用选项:
  --write                  写入 publish/；不加时只预览
  --json                   输出 JSON 摘要
  --platforms "短图文,视频号,小红书,公众号,B站,抖音"  指定平台

说明:
  从单 Agentic 工作台读取终稿、审核、情报边界和运营包装，生成分平台发布包。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    write: false,
    json: false,
    platforms: "视频号,小红书,公众号,B站,抖音",
    help: false,
  };

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--write") args.write = true;
    else if (item === "--json") args.json = true;
    else if (item === "--platforms") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--platforms 需要一个值");
      args.platforms = value;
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

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function extractQuotedValue(text, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`${escaped}\\s*《([^》]+)》`),
    new RegExp(`${escaped}\\s*[“"]([^”"]+)[”"]`),
  ];

  for (const pattern of patterns) {
    const match = String(text || "").match(pattern);
    if (match?.[1]) return cleanInline(match[1]);
  }
  return "";
}

function extractAfterLabel(text, label) {
  const source = String(text || "");
  const index = source.indexOf(label);
  if (index === -1) return "";

  const value = source
    .slice(index + label.length)
    .replace(/^[：:\s]+/, "")
    .replace(/^强调\s*/, "")
    .trim();
  if (!value || value.startsWith("《") || value.startsWith("“") || value.startsWith('"')) return "";
  return cleanInline(value.split(/[；;。]/)[0]);
}

function parseOperation(raw) {
  const cleaned = cleanInline(raw);
  return {
    raw: cleaned,
    title:
      extractQuotedValue(cleaned, "标题") ||
      (/^(前三秒|简介)/.test(cleaned) ? "" : cleaned),
    cover: extractQuotedValue(cleaned, "封面") || extractQuotedValue(cleaned, "首图"),
    hook: extractQuotedValue(cleaned, "前三秒") || extractAfterLabel(cleaned, "前三秒"),
    intro: extractAfterLabel(cleaned, "简介"),
  };
}

function splitParagraphs(text) {
  return text
    .split(/\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizePlatformName(name) {
  const cleaned = name.trim().toLowerCase();
  if (["短图文", "短文", "判断清单", "shorttext", "short-text", "short_text"].includes(cleaned)) return "短图文";
  if (["视频号", "shipinhao", "videohao"].includes(cleaned)) return "视频号";
  if (["小红书", "xiaohongshu", "xhs", "rednote"].includes(cleaned)) return "小红书";
  if (["公众号", "微信公号", "gongzhonghao"].includes(cleaned)) return "公众号";
  if (["b站", "哔哩哔哩", "bilibili", "bili"].includes(cleaned)) return "B站";
  if (["抖音", "douyin", "tiktok"].includes(cleaned)) return "抖音";
  return name.trim();
}

function isInterfaceShiftLike(text) {
  return (
    /AI\s*浏览器|AI浏览器|浏览器|网页|搜索框|AI\s*Mode|Atlas|Comet|搜索|答案框|代理任务|素材层/.test(text) ||
    (/AI|智能体|大模型/.test(text) && /入口/.test(text))
  );
}

function isSportsLiveCampaignLike(text) {
  const event = /世界杯|欧洲杯|奥运会|亚洲杯|世俱杯/.test(text);
  const viewing = /直播|持权转播|赛程|预约|回看|精彩瞬间|看球|观赛|赛事专区/.test(text);
  return event && viewing;
}

function isSportsTravelVlogLike(text) {
  return (
    isSportsLiveCampaignLike(text) &&
    /机票钱花了|最好的位置.{0,8}手机|时代广场|飞机上.{0,20}酒店|决赛远座位|赛前竞猜|竞猜页/.test(text)
  );
}

function isAgenticPhoneLike(text) {
  return /智能体手机|AI\s*手机|AI手机|STEPX|Step\s*AOS|Amoo|交互背屏|结果交互/i.test(text);
}

function isHardwareSubscriptionLike(text) {
  const hardware = /AI\s*眼镜|AI眼镜|智能眼镜|Ray-Ban\s*Meta|Conversation\s*Focus|Meta\s*One/i.test(text);
  const subscription = /订阅|月费|付费|额度|时长|3\s*小时|15\s*小时|续费|Premium|能力|所有权|买下设备/i.test(text);
  return hardware && subscription;
}

function isIpoLike(text) {
  const normalized = String(text || "").replace(/\s+/g, " ");
  if (/IPO|股票|估值|指数资金|接盘|买未来|承担未来价格|发行价|公开市场|散户|招股书|募资/i.test(normalized)) return true;
  return /上市/.test(normalized) && /交易所|股票|股份|市值|认购|发行|上市公司/.test(normalized);
}

function isDocumentForensicsLike(text) {
  return /官方.{0,10}(更新|更正|修订)|更新记录|变更记录|产品退出|能力保留|不再.{0,10}(使用|运营)|(?:产品|项目|服务|系统).{0,8}(?:停用|下线|撤回)|(?:停用|下线|撤回).{0,8}(?:产品|项目|服务|系统)/.test(text);
}

function isShortTextTask(context) {
  return /短图文|短文|判断清单|现场判断|判断流|short[-_\s]?text|shorttext/i.test(
    `${context.type || ""}\n${context.platforms || ""}\n${context.topic || ""}\n${context.operations || ""}\n${context.script || ""}`,
  );
}

function topicText(context) {
  return `${context.topic}\n${context.axis}\n${context.script}\n${context.operations}`;
}

function tagLine(context) {
  const text = topicText(context);
  if (isShortTextTask(context)) return "#短图文 #商业判断 #内容创业 #潘越飞";
  if (isSportsLiveCampaignLike(text)) return "#世界杯 #小红书世界杯 #世界杯决赛 #看球";
  if (isOrganizationCommentary(text)) return "#DeepSeek #组织管理 #AI公司 #商业观察";
  if (isAgenticPhoneLike(text)) return "#STEPXNeo #AI手机 #智能体 #科技商业";
  if (isDocumentForensicsLike(text)) return "#亚马逊 #机器人 #物理AI #科技商业";
  if (isHardwareSubscriptionLike(text)) return "#AI眼镜 #Meta #AI硬件 #科技商业";
  if (isInterfaceShiftLike(text)) return "#AI浏览器 #搜索入口 #内容产业 #科技商业";
  if (isIpoLike(text)) return "#IPO #科技商业 #财经思考 #商业观察";
  return "#科技商业 #AI观察 #商业思考 #潘越飞";
}

function parsePlatforms(input) {
  return input
    .split(/[,，]/)
    .map(normalizePlatformName)
    .filter(Boolean);
}

function fallbackTitle(context) {
  return (
    context.topic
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
      .replace(/\s*[｜|](?:旧版|新版)完整链路\s*/g, "")
      .replace(/\s*[｜|](?:旧版|新版)(?:大纲闸门)?\s*$/g, "")
      .replace(/\s*测试\s*/g, "")
      .trim() || context.topic
  );
}

function contextFromRun(runDir) {
  const status = readJson(path.join(runDir, "status.json"));
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const script = extractFinalScript(workbench);
  const review = extractSection(workbench, "审核");
  if (script.length < 80) throw new Error("工作台还没有完整终稿，不能生成发布包。");
  if (!/能否交付：\s*(通过|是|可以)/.test(review)) throw new Error("工作台尚未通过审核，不能生成发布包。");

  const operations = extractSection(workbench, "运营包装");
  const videohaoCandidates = extractSection(workbench, "视频号发布候选");
  const radar = extractSection(workbench, "情报雷达");
  const axis = extractBlock(workbench, "主轴");
  const topic = status.topic || path.basename(runDir);
  const baseTitle = fallbackTitle({ topic });
  const videohao = extractBullet(operations, "视频号");
  const xhs = extractBullet(operations, "小红书");
  const gongzhonghao = extractBullet(operations, "公众号");
  const bilibili = extractBullet(operations, "B站");
  const douyin = extractBullet(operations, "抖音");
  const shorttext = extractBullet(operations, "短图文");
  const videohaoTitle1 = extractBullet(videohaoCandidates, "标题候选1") || extractBullet(operations, "标题候选1");
  const videohaoTitle2 = extractBullet(videohaoCandidates, "标题候选2") || extractBullet(operations, "标题候选2");
  const videohaoPost1 = extractBullet(videohaoCandidates, "发布文案1") || extractBullet(operations, "发布文案1");
  const videohaoPost2 = extractBullet(videohaoCandidates, "发布文案2") || extractBullet(operations, "发布文案2");

  return {
    run_id: status.run_id || path.basename(runDir),
    topic,
    type: status.type || "",
    platforms: status.platforms || "",
    title: baseTitle,
    script,
    paragraphs: splitParagraphs(script),
    operations,
    radar,
    axis,
    risk: extractBullet(review, "最大风险"),
    videohao,
    shorttext,
    xhs,
    gongzhonghao,
    bilibili,
    douyin,
    videohaoTitle1,
    videohaoTitle2,
    videohaoPost1,
    videohaoPost2,
    videohaoOp: parseOperation(videohao),
    xhsOp: parseOperation(xhs),
    gongzhonghaoOp: parseOperation(gongzhonghao),
    bilibiliOp: parseOperation(bilibili),
    douyinOp: parseOperation(douyin),
    output_dir: path.join(runDir, "publish"),
    run_dir: runDir,
  };
}

function buildShortText(context) {
  const title = extractQuotedValue(context.shorttext, "标题") || context.title;
  const share = extractQuotedValue(context.shorttext, "转发语") || "不是把事情讲完整，而是把判断打进去。";
  const text = topicText(context);
  const checks = [
    "确认正文没有括号画面、口播提示、分镜表和公众号式摘要。",
    "确认每个编号段第一句都是判断，不是解释。",
    "涉及公司、价格、政策、投融资时，复核事实边界。",
    "锋利表达要打商业模式、平台机制、组织惯性和旧路径依赖，不攻击无辜群体。",
    ...(isIpoLike(text) ? ["财经交易相关选题不得写成买卖建议，不写确定涨跌。"] : []),
  ];

  return [
    `# 短图文发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【转发语】`,
    share,
    ``,
    `【正文】`,
    ``,
    context.script,
    ``,
    `【标签】`,
    tagLine(context),
    ``,
    `【发布前检查】`,
    ...checks.map((item) => `- ${item}`),
    `- ${context.risk || "复核事实边界。"}`,
    ``,
  ].join("\n");
}

function buildVideohao(context) {
  const title = context.videohaoTitle1 || context.videohaoOp.title || context.title;
  const cover = context.videohaoOp.cover || title;
  const text = topicText(context);
  const post1 = context.videohaoPost1 || (isSportsLiveCampaignLike(text)
    ? `现场不可替代，直播也不是退而求其次。它解决的是：你不在现场，能不能仍然进入同一个时刻。${tagLine(context)}`
    : isOrganizationCommentary(text)
    ? `擦掉组织图很容易，把共识、探索时间、聚焦和责任重新写回来，才是真成本。${tagLine(context)}`
    : isHardwareSubscriptionLike(text)
    ? `AI 硬件订阅化真正值得警惕的，不是多一个月费，而是买下设备之后，能力还要继续买。${tagLine(context)}`
    : isIpoLike(text)
      ? `这期不聊 ${context.title} 能不能追，先看懂事实、价格和谁在承担风险。${tagLine(context)}`
      : `${context.title} 真正值得看的，不是又发生了什么，而是它改变了谁的选择、谁的成本和谁的下一步动作。${tagLine(context)}`);
  const post2 = context.videohaoPost2 || "";
  const pinned = isSportsLiveCampaignLike(text)
    ? "你看世界杯决赛，更在意现场感、画质，还是和一群人一起聊？"
    : isOrganizationCommentary(text)
    ? "如果一家公司取消 KPI 和汇报线，你认为最先需要补上的是什么？"
    : isAgenticPhoneLike(text)
    ? "你愿意把哪一步交给 AI？又会要求它在哪一步先停下来问你？"
    : isDocumentForensicsLike(text)
    ? "你更看重科技公司发布了什么，还是它后来主动停掉了什么？"
    : isHardwareSubscriptionLike(text)
    ? "你能接受已经买下来的 AI 硬件功能，再按月给使用额度吗？"
    : isInterfaceShiftLike(text)
    ? "你觉得 AI 浏览器会让你更少点开网页吗？"
    : isIpoLike(text)
      ? "你觉得这类科技 IPO，普通人最该看事实、价格，还是顺序？"
      : `你觉得 ${context.title} 真正改变的是功能，还是用户下一步动作？`;
  const checks = isSportsLiveCampaignLike(text)
    ? [
        "半决赛结束后更新决赛双方、赛程花字和预约录屏。",
        "‘无延迟、无广告’按客户口径保留，发布前须由品牌终审确认。",
        "小红书 Logo 不与球星或比赛画面处于同一图层。",
        ...(isSportsTravelVlogLike(text)
          ? [
              "出发前由品牌书面确认美国 IP 下世界杯专区、直播、回看和竞猜的可用范围；未确认时只用出发前真实录屏或国内授权同步录屏，不伪装美国现场播放。",
              "只有实际座位足够远才使用远座位吐槽；竞猜实际命中才使用‘猜中了’版本。",
            ]
          : []),
      ]
    : isOrganizationCommentary(text)
    ? [
        "明确标注发言来自流出材料，不写成 DeepSeek 官方发布的完整逐字稿。",
        "引用具体原话时逐条复核来源；无法核验的内容用转述，不加引号。",
      ]
    : isAgenticPhoneLike(text)
    ? ["背屏作为行动回执窗口是产品建议，不写成已公布功能。", "复核 7 月 17 日首秀后的价格、上市和体验更新。"]
    : isDocumentForensicsLike(text)
    ? ["复核同一官方页面的发布日期、更新时间和原文。", "官方未解释停用原因，不写成本、安全、稳定性等推测为事实。"]
    : isHardwareSubscriptionLike(text)
    ? ["Meta 官方事实可用；订阅价格只按媒体报道处理，不写成官方口径。", "Conversation Focus 是否完全 on-device 只写成媒体争议，不写成绝对事实。"]
    : isInterfaceShiftLike(text)
    ? ["复核官方产品表述和第三方研究口径。", "第三方点击率研究只写趋势参考，不写成绝对因果。"]
    : isIpoLike(text)
      ? ["不写投资建议，不写确定涨跌。", "复核事实边界和最终公告。"]
      : ["复核事实边界。", "分平台版本不得出现与选题无关的旧模板词。"];

  return [
    `# 视频号发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【备选标题】`,
    context.videohaoTitle2 || context.videohaoOp.title || context.title,
    ``,
    `【封面】`,
    cover,
    ``,
    `【发布文案】`,
    post1,
    ...(post2 ? [``, `【备选发布文案】`, post2] : []),
    ``,
    `【口播稿】`,
    ``,
    context.script,
    ``,
    `【置顶评论】`,
    pinned,
    ``,
    `【发布前检查】`,
    `- ${context.risk || "复核事实边界。"}`,
    ...checks.map((item) => `- ${item}`),
    ``,
  ].join("\n");
}

function buildXiaohongshu(context) {
  const title = context.xhsOp.title || context.title;
  const cover = context.xhsOp.cover || title;
  const text = topicText(context);
  const tags = tagLine(context);

  if (isDocumentForensicsLike(text)) {
    return [
      `# 小红书发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【首图】`,
      cover,
      ``,
      `【首屏文案】`,
      `同一张官方页面，先发布一个机器人，后来又补了一行：我们已经不用它了。`,
      ``,
      `【图文分页】`,
      `1. ${cover}`,
      `2. 2025：它曾被放进真实生产测试`,
      `3. 2026：官方更新称已不再用于运营`,
      `4. 两件事同时成立：产品退出，底层技术留下`,
      `5. 官方没有解释的原因，保持空白`,
      `6. 真正成熟的公司，被停掉的项目也没有白做`,
      ``,
      `【正文】`,
      context.script,
      ``,
      `【评论区引导】`,
      `你更愿意相信只报喜的科技公司，还是愿意公开变更记录的科技公司？`,
      ``,
      `【标签】`,
      tags,
      ``,
      `【发布前检查】`,
      `- 不猜测停用原因，不把“底层技术继续”写成 Blue Jay 改名复活。`,
      `- ${context.risk || "复核事实边界。"}`,
      ``,
    ].join("\n");
  }

  if (isHardwareSubscriptionLike(text)) {
    return [
      `# 小红书发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【首图】`,
      cover,
      ``,
      `【首屏文案】`,
      `买了设备之后，最有用的 AI 能力还要按月给额度，这才是 Meta AI 眼镜争议里真正值得警惕的地方。`,
      ``,
      `【图文分页】`,
      `1. ${cover}`,
      `2. 官方事实：哪些能力免费，哪些能力进入订阅额度？`,
      `3. 用户账本：设备买断之后，能力为什么还会继续收费？`,
      `4. 产品边界：AI 硬件卖的是硬件，还是后续能力？`,
      `5. 最后判断：真正的问题不是订阅，而是所有权边界开始变模糊。`,
      ``,
      `【正文】`,
      context.paragraphs.slice(0, 10).join("\n\n"),
      ``,
      `【评论区引导】`,
      `你能接受 AI 硬件买完以后，核心功能再按月给额度吗？`,
      ``,
      `【标签】`,
      tags,
      ``,
      `【发布前检查】`,
      `- 订阅价格如果不是官方来源，只能写“媒体报道”。`,
      `- ${context.risk || "复核事实边界。"}`,
      ``,
    ].join("\n");
  }

  if (!isIpoLike(text)) {
    return [
      `# 小红书发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【首图】`,
      cover,
      ``,
      `【首屏文案】`,
      `${title}，真正值得看的不是热闹，而是它改变了谁的选择和成本。`,
      ``,
      `【图文分页】`,
      `1. ${cover}`,
      `2. 先看事实：这件事到底发生了什么？`,
      `3. 再看产品：它解决了什么，又制造了什么问题？`,
      `4. 最后看账本：谁买单，谁承担后续成本？`,
      `5. 结尾判断：真正的变化，通常藏在用户下一步动作里。`,
      ``,
      `【正文】`,
      context.paragraphs.slice(0, 10).join("\n\n"),
      ``,
      `【评论区引导】`,
      `你觉得这件事真正改变的是功能，还是用户的选择方式？`,
      ``,
      `【标签】`,
      tags,
      ``,
      `【发布前检查】`,
      `- 复核标题、文案和评论区，避免混入其他主题的旧模板话术。`,
      `- ${context.risk || "复核事实边界。"}`,
      ``,
    ].join("\n");
  }

  return [
    `# 小红书发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【首图】`,
    cover,
    ``,
    `【首屏文案】`,
    `${title}，最值得看的不是热闹，而是谁在买未来、谁在承担价格。`,
    ``,
    `【图文分页】`,
    `1. ${cover}`,
    `2. 先看事实：哪些信息可以写进正文？`,
    `3. 再看价格：未来被提前算进多少？`,
    `4. 最后看顺序：谁先买，谁后买？`,
    `5. 普通人最该避开的，是把信仰当收益。`,
    ``,
    `【正文】`,
    context.paragraphs.slice(0, 10).join("\n\n"),
    ``,
    `【评论区引导】`,
    `如果你只看一件事，你会先看业务、价格，还是谁在买单？`,
    ``,
    `【标签】`,
    tags,
    ``,
    `【发布前检查】`,
    `- 把“接盘”相关表达降火，避免像投资建议。`,
    `- ${context.risk || "复核事实边界。"}`,
    ``,
  ].join("\n");
}

function buildGongzhonghao(context) {
  const title = context.gongzhonghaoOp.title || context.title;
  const text = topicText(context);

  if (isDocumentForensicsLike(text)) {
    return [
      `# 公众号发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【摘要】`,
      `同一官方页面记录了 Blue Jay 从发布到停用。真正值得看的，不是翻车，而是一家公司如何让产品退出、能力留下。`,
      ``,
      `## 一、一行更新改写整篇发布稿`,
      context.paragraphs.slice(0, 6).join("\n\n"),
      ``,
      `## 二、产品退出，不等于技术归零`,
      context.paragraphs.slice(6, 14).join("\n\n"),
      ``,
      `## 三、公开变更记录也是产业能力`,
      context.paragraphs.slice(14).join("\n\n"),
      ``,
      `【事实边界】`,
      context.radar,
      ``,
      `【发布前检查】`,
      `- 官方未解释停用原因，所有推测保持留白。`,
      `- ${context.risk || "复核事实边界。"}`,
      ``,
    ].join("\n");
  }

  if (isHardwareSubscriptionLike(text)) {
    return [
      `# 公众号发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【摘要】`,
      `AI 硬件订阅化真正改变的，不只是收费方式，而是设备所有权和能力所有权开始分开。`,
      ``,
      `## 一、先看官方事实`,
      context.paragraphs.slice(0, 5).join("\n\n"),
      ``,
      `## 二、再看产品所有权`,
      context.paragraphs.slice(5, 11).join("\n\n"),
      ``,
      `## 三、最后看商业账本`,
      context.paragraphs.slice(11).join("\n\n"),
      ``,
      `【事实边界】`,
      context.radar,
      ``,
      `【发布前检查】`,
      `- ${context.risk || "复核事实边界。"}`,
      `- 价格、额度、on-device 争议分清官方事实和媒体报道。`,
      ``,
    ].join("\n");
  }

  if (!isIpoLike(text)) {
    return [
      `# 公众号发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【摘要】`,
      `${context.title} 的核心不是热闹，而是事实、产品逻辑和谁承担后续成本。`,
      ``,
      `## 一、先看事实`,
      context.paragraphs.slice(0, 5).join("\n\n"),
      ``,
      `## 二、再看产品逻辑`,
      context.paragraphs.slice(5, 11).join("\n\n"),
      ``,
      `## 三、最后看商业账本`,
      context.paragraphs.slice(11).join("\n\n"),
      ``,
      `【事实边界】`,
      context.radar,
      ``,
      `【发布前检查】`,
      `- ${context.risk || "复核事实边界。"}`,
      `- 复核标题、文案和评论区，避免混入其他主题的旧模板话术。`,
      ``,
    ].join("\n");
  }

  return [
    `# 公众号发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【摘要】`,
    `${context.title} 的核心不是热闹，而是事实、价格和接盘顺序。`,
    ``,
    `## 一、先看事实`,
    context.paragraphs.slice(0, 5).join("\n\n"),
    ``,
    `## 二、再看价格`,
    context.paragraphs.slice(5, 12).join("\n\n"),
    ``,
    `## 三、最后看谁承担未来`,
    context.paragraphs.slice(12).join("\n\n"),
    ``,
    `【事实边界】`,
    context.radar,
    ``,
    `【发布前检查】`,
    `- ${context.risk || "复核事实边界。"}`,
    `- 公众号版可补一张“事实/价格/接盘顺序”三列表格。`,
    ``,
  ].join("\n");
}

function buildBilibili(context) {
  const title = context.bilibiliOp.title || context.title;
  const text = topicText(context);

  if (isDocumentForensicsLike(text)) {
    return [
      `# B站发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【简介】`,
      `从同一官方页面的发布与更新出发，拆清 Blue Jay 的产品退出、底层技术留存，以及官方没有说明的停用原因。`,
      ``,
      `【时间轴】`,
      `00:00 科技公司最诚实的一句话`,
      `00:25 Blue Jay 当初承诺了什么`,
      `01:05 官方后来更新了什么`,
      `01:45 产品退出与能力留下`,
      `02:35 为什么退出机制也是产业能力`,
      ``,
      `【置顶评论】`,
      `你更看重科技公司发布了什么，还是它后来主动停掉了什么？`,
      ``,
      `【标签】`,
      tagLine(context),
      ``,
    ].join("\n");
  }

  if (isHardwareSubscriptionLike(text)) {
    const intro = context.bilibiliOp.intro
      ? `这期聊 ${context.title}：${context.bilibiliOp.intro}。`
      : `这期聊 ${context.title}：从官方事实、订阅边界和 AI 硬件商业账本，看买下设备之后能力还属不属于你。`;

    return [
      `# B站发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【简介】`,
      intro,
      ``,
      `【时间轴】`,
      `00:00 买了 AI 眼镜之后，能力为什么还要按月给额度`,
      `00:30 Meta 官方事实里能确定什么`,
      `01:10 Conversation Focus 争议的真正问题`,
      `02:00 AI 硬件订阅化的商业账本`,
      `03:00 结尾判断：设备所有权和能力所有权开始分开`,
      ``,
      `【置顶评论】`,
      `你能接受 AI 硬件买完以后，核心能力继续按月收费吗？`,
      ``,
      `【标签】`,
      tagLine(context),
      ``,
    ].join("\n");
  }

  if (!isIpoLike(text)) {
    const intro = context.bilibiliOp.intro
      ? `这期聊 ${context.title}：${context.bilibiliOp.intro}。`
      : `这期聊 ${context.title}：先看事实边界，再看产品逻辑和商业账本。`;

    return [
      `# B站发布包`,
      ``,
      `【标题】`,
      title,
      ``,
      `【简介】`,
      intro,
      ``,
      `【时间轴】`,
      `00:00 这件事最值得看的不是热闹`,
      `00:30 先把事实边界讲清楚`,
      `01:10 产品逻辑到底变在哪里`,
      `02:00 谁买单，谁承担后续成本`,
      `03:00 结尾判断`,
      ``,
      `【置顶评论】`,
      `你觉得这件事真正改变的是功能，还是用户下一步动作？`,
      ``,
      `【标签】`,
      tagLine(context),
      ``,
    ].join("\n");
  }

  const intro = context.bilibiliOp.intro
    ? `这期聊 ${context.title}：${context.bilibiliOp.intro}。`
    : `这期聊 ${context.title}：不只看火箭和马斯克，也看指数规则、估值和散户情绪。`;

  return [
    `# B站发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【简介】`,
    intro,
    ``,
    `【时间轴】`,
    `00:00 为什么这次不是普通 IPO`,
    `00:30 官方文件里能确定什么`,
    `01:10 估值和指数规则为什么关键`,
    `02:00 普通人真正该看懂的接盘顺序`,
    `03:00 结尾判断`,
    ``,
    `【置顶评论】`,
    `你更关心 SpaceX 本身，还是 IPO 之后谁来买单？`,
    ``,
    `【标签】`,
    tagLine(context),
    ``,
  ].join("\n");
}

function buildDouyin(context) {
  const title = context.douyinOp.title || context.title;
  const text = topicText(context);
  const hook = context.douyinOp.hook || (isDocumentForensicsLike(text)
    ? `科技公司最诚实的一句话：这个机器人，我们不用了。`
    : isHardwareSubscriptionLike(text)
    ? `你买了一副 AI 眼镜，最有用的能力却开始按月给额度。`
    : isIpoLike(text)
      ? `${context.title} 最值得看的，不是火箭，是谁最后买单。`
      : `${context.title} 最值得看的，不是热闹，是它改变了谁的下一步动作。`);
  const post = isDocumentForensicsLike(text)
    ? `Blue Jay 退出运营，但底层技术继续。产品可以停，能力不能白做。`
    : isHardwareSubscriptionLike(text)
    ? `AI 硬件订阅化真正值得警惕的，不是多一个月费，而是买下设备之后，能力还要继续买。`
    : isIpoLike(text)
      ? `别只看马斯克，先看懂事实、价格和谁在承担未来。`
      : `先看懂事实边界，再看产品逻辑和谁承担后续成本。`;
  const comment = isDocumentForensicsLike(text)
    ? `你更愿意相信只报喜的科技公司，还是愿意公开变更记录的科技公司？`
    : isHardwareSubscriptionLike(text)
    ? `你能接受 AI 硬件买完以后，核心能力继续按月收费吗？`
    : isIpoLike(text)
      ? `你觉得这类 IPO 最该看业务，还是看价格？`
      : `你觉得这件事真正改变的是功能，还是用户下一步动作？`;
  const checks = isDocumentForensicsLike(text)
    ? ["不猜测停用原因，不把‘底层技术继续’写成产品复活。"]
    : isHardwareSubscriptionLike(text)
    ? ["订阅价格如果不是官方来源，只能写“媒体报道”。", "on-device 争议只写成争议，不写成定论。"]
    : isIpoLike(text)
      ? ["降低“接盘”刺激度，不做买卖建议。"]
      : ["复核标题、文案和评论区，避免混入其他主题的旧模板话术。"];

  return [
    `# 抖音发布包`,
    ``,
    `【标题】`,
    title,
    ``,
    `【前三秒】`,
    hook,
    ``,
    `【口播压缩版】`,
    context.paragraphs.slice(0, 9).join("\n\n"),
    ``,
    `【发布文案】`,
    post,
    ``,
    `【评论区引导】`,
    comment,
    ``,
    `【发布前检查】`,
    ...checks.map((item) => `- ${item}`),
    `- ${context.risk || "复核事实边界。"}`,
    ``,
  ].join("\n");
}

function buildPackage(runDir, args) {
  const context = contextFromRun(runDir);
  const requested = parsePlatforms(args.platforms);
  const files = {};
  const text = topicText(context);

  if (requested.includes("短图文")) files["shorttext.md"] = buildShortText(context);
  if (requested.includes("视频号")) files["videohao.md"] = buildVideohao(context);
  if (requested.includes("小红书")) files["xiaohongshu.md"] = buildXiaohongshu(context);
  if (requested.includes("公众号")) files["gongzhonghao.md"] = buildGongzhonghao(context);
  if (requested.includes("B站")) files["bilibili.md"] = buildBilibili(context);
  if (requested.includes("抖音")) files["douyin.md"] = buildDouyin(context);

  if (!Object.keys(files).length) throw new Error("没有匹配到可生成的平台。");

  const source = `${context.topic}\n${context.axis}\n${context.script}`;
  const output = Object.values(files).join("\n");
  const collisions = [
    { pattern: /Blue Jay|亚马逊|Amazon/i, allowed: /Blue Jay|亚马逊|Amazon/i.test(source), label: "Blue Jay/亚马逊" },
    { pattern: /SpaceX|马斯克/i, allowed: /SpaceX|马斯克/i.test(source), label: "SpaceX/马斯克" },
    { pattern: /Cybercab|NHTSA/i, allowed: /Cybercab|NHTSA/i.test(source), label: "Cybercab/NHTSA" },
    { pattern: /Conversation Focus|Meta AI 眼镜/i, allowed: /Conversation Focus|Meta AI 眼镜/i.test(source), label: "Meta AI 眼镜" },
  ];
  for (const collision of collisions) {
    if (!collision.allowed && collision.pattern.test(output)) throw new Error(`发布包主题串题：出现无关 ${collision.label} 模板。`);
  }
  if (!isIpoLike(source) && /接盘|承担未来价格|买未来/.test(output)) {
    throw new Error("发布包主题串题：非 IPO 选题出现交易模板语言。");
  }
  if (isSportsLiveCampaignLike(source) && /AI\s*浏览器|浏览器战争|搜索入口|网页可能不再是目的地/.test(output)) {
    throw new Error("发布包主题串题：体育赛事商单误入 AI 浏览器模板。");
  }

  const labels = {
    "shorttext.md": "短图文",
    "videohao.md": "视频号",
    "xiaohongshu.md": "小红书",
    "gongzhonghao.md": "公众号",
    "bilibili.md": "B站",
    "douyin.md": "抖音",
  };
  const manifest = {
    schema_version: "content.agentic.publish.v1",
    generated_at: new Date().toISOString(),
    run_id: context.run_id,
    topic: context.topic,
    platforms: Object.keys(files).map((name) => labels[name]),
    files: Object.keys(files),
    reminders: [
      "正式发布前复核 A 类官方来源和最终事实边界。",
      "分平台版本不得出现与选题无关的旧模板词。",
      ...(isIpoLike(text)
        ? ["财经交易相关选题不得写成买卖建议，不写确定涨跌。"]
        : ["发布前按主题族复查标题、置顶评论和发布前检查。"]),
    ],
  };

  return { ...context, files, manifest };
}

function writePackage(result) {
  fs.mkdirSync(result.output_dir, { recursive: true });
  for (const [name, content] of Object.entries(result.files)) {
    fs.writeFileSync(path.join(result.output_dir, name), content);
  }
  writeJson(path.join(result.output_dir, "manifest.json"), result.manifest);

  const statusPath = path.join(result.run_dir, "status.json");
  const status = readJson(statusPath);
  writeJson(statusPath, {
    ...status,
    current_stage: "publish_ready",
    next_action: "单 Agentic 发布包已生成，可进入人工发布检查或平台精修。",
    publish_ready: true,
    publish_dir: "publish",
    publish_platforms: result.manifest.platforms.join(","),
    updated_at: new Date().toISOString(),
  });
}

function printHuman(result, wrote) {
  console.log(`${wrote ? "已写入" : "预览"}发布包：${result.output_dir}`);
  console.log(`平台：${result.manifest.platforms.join("、")}`);
  for (const [name, content] of Object.entries(result.files)) {
    console.log(`\n--- ${name} ---`);
    console.log(content.slice(0, 900));
    if (content.length > 900) console.log("...");
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const runDir = resolveRun(args.run);
  const result = buildPackage(runDir, args);
  if (args.write) writePackage(result);

  if (args.json) {
    const { files } = result;
    console.log(
      JSON.stringify(
        {
          run_id: result.run_id,
          topic: result.topic,
          output_dir: result.output_dir,
          platforms: result.manifest.platforms,
          files: Object.keys(files),
          file_count: Object.keys(files).length,
          wrote: args.write,
        },
        null,
        2,
      ),
    );
  } else printHuman(result, args.write);
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
