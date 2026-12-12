#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  isOrganizationCommentary,
  isTechProductCritique,
} from "../lib/content-theme.mjs";
import { extractFinalScript } from "../lib/script-integrity.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/ops.mjs [任务目录或 run_id] [选项]

常用选项:
  --input    模型根据当前正文创作的发布包装 JSON；正式生产必填
  --write    写入 workbench.md 和 status.json；不加时只预览
  --force    已生成发布包时允许重新生成运营包装
  --json     输出 JSON 摘要

说明:
  读取已通过审核的单 Agentic 工作台，生成运营包装字段。
  短图文任务会优先生成“短图文”包装，再给出可拆成短视频/公众号长文的边界建议。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    write: false,
    force: false,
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
    else if (item === "--input") { args.input = rest.shift(); if (!args.input) throw new Error("--input 缺少路径"); }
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

function extractLineValue(section, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`^- ${escaped}：(.+)$`, "m"));
  return cleanInline(match?.[1] || "");
}

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function trimText(text, max = 80) {
  const cleaned = cleanInline(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}...`;
}

function extractSubject(topic) {
  return cleanInline(topic)
    .replace(/^AB\d+-[^-]+-/i, "")
    .replace(/^有前置编导-/g, "")
    .replace(/^无前置编导-/g, "")
    .replace(/\s*-?[vV]\d+\s*/g, "")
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
    .trim();
}

function quoteTitle(text) {
  return cleanInline(text).replace(/[《》“”"]/g, "");
}

function isIpoLike(text) {
  const normalized = cleanInline(text);
  if (/IPO|股票|估值|指数资金|接盘|买未来|承担未来价格|发行价|公开市场|散户|招股书|募资/i.test(normalized)) return true;
  return /上市/.test(normalized) && /交易所|股票|股份|市值|认购|发行|上市公司/.test(normalized);
}

function isTechCritiqueLike(text) {
  return isTechProductCritique(text);
}

function isAutonomousVehicleCritiqueLike(text) {
  return /自动驾驶|无人驾驶|Robotaxi|robotaxi|Cybercab|cybercab|刹车踏板|方向盘|ADS|FMVSS|NHTSA|Zoox|安全员|L4|AVs?/.test(
    text,
  );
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

function isDocumentForensicsLike(text) {
  return /官方.{0,10}(更新|更正|修订)|更新记录|变更记录|产品退出|能力保留|不再.{0,10}(使用|运营)|(?:产品|项目|服务|系统).{0,8}(?:停用|下线|撤回)|(?:停用|下线|撤回).{0,8}(?:产品|项目|服务|系统)/.test(text);
}

function isShortTextTask(context) {
  return /短图文|短文|判断清单|现场判断|判断流|short[-_\s]?text|shorttext/i.test(
    `${context.type || ""}\n${context.platforms || ""}\n${context.topic || ""}\n${context.script || ""}`,
  );
}

function tagKeywords(context) {
  const text = `${context.topic}\n${context.axis}\n${context.script}`;
  if (isShortTextTask(context)) return ["#短图文", "#商业判断", "#内容创业", "#潘越飞"];
  if (isSportsLiveCampaignLike(text)) return ["#世界杯", "#小红书世界杯", "#世界杯决赛", "#看球"];
  if (isOrganizationCommentary(text)) return ["#DeepSeek", "#组织管理", "#AI公司", "#商业观察"];
  if (isAgenticPhoneLike(text)) return ["#STEPXNeo", "#AI手机", "#智能体", "#科技商业"];
  if (isDocumentForensicsLike(text)) return ["#亚马逊", "#机器人", "#物理AI", "#科技商业"];
  if (isHardwareSubscriptionLike(text)) return ["#AI眼镜", "#Meta", "#AI硬件", "#科技商业"];
  if (isInterfaceShiftLike(text)) return ["#AI浏览器", "#搜索入口", "#内容产业", "#科技商业"];
  if (isAutonomousVehicleCritiqueLike(text)) return ["#自动驾驶", "#Robotaxi", "#智能汽车", "#科技商业"];
  if (isTechCritiqueLike(text)) return ["#科技产业", "#AI硬件", "#商业观察", "#科技商业"];
  if (isIpoLike(text)) return ["#IPO", "#科技商业", "#财经思考", "#商业观察"];
  return ["#科技商业", "#AI观察", "#商业思考", "#潘越飞"];
}

function buildVideohaoCandidates(context, subject, axis, ending, baseTitle) {
  const tags = tagKeywords(context).join(" ");
  const text = `${context.topic}\n${context.axis}\n${context.script}`;
  if (isSportsLiveCampaignLike(text)) {
    if (isSportsTravelVlogLike(text)) {
      return {
        title1: "机票钱花了，才发现最好的位置在手机里",
        title2: "我飞到世界杯决赛现场，最清楚的位置却在你手机里",
        post1: `我飞了半个地球去看世界杯决赛，坐下后却发现：现场给我全身的情绪，手机帮你看清关键细节。从出发前的补课，到赛前竞猜，再到终场比分，这趟旅程最有意思的不是谁替代谁，而是它们怎么分工。${tags}`,
        post2: `第一次来纽约，我在出发前补比赛，到了纽约查攻略、看赛程，进场前还留下了竞猜。坐进看台后才发现：现场不可替代，屏幕前的人反而能把关键细节看得更清楚。${tags}`,
      };
    }
    return {
      title1: "为了看这场世界杯决赛，我进了两道门",
      title2: "同一场世界杯决赛，为什么应该有两种入场方式？",
      post1: `为了走进世界杯决赛现场，我要穿过一道真实闸机。但对大多数球迷，另一道门在手机里。现场不可替代，直播也不是退而求其次。它解决的是：你不在现场，能不能仍然进入同一个时刻。${tags}`,
      post2: `一张现场球票，只能对应一个座位。一场世界杯决赛，应该属于所有愿意在同一刻为它心跳的人。来小红书看世界杯决赛。${tags}`,
    };
  }
  if (isAgenticPhoneLike(text)) {
    return {
      title1: "AI 手机最该让你看见的，可能是它正在做什么",
      title2: "STEPX Neo 背后这块屏，我更关心它能不能“交代”",
      post1: `智能体手机真正拿走的，不只是几次点击，而是用户的行动权。STEPX Neo 的交互背屏给了我一个具体问题：AI 替你行动时，每一步能不能看见、确认、留痕和撤回？${tags}`,
      post2: `省步骤决定 AI 手机好不好用，行动能否被看见和喊停，决定你敢不敢把事情交给它。背屏成为“行动回执窗口”是我的产品建议，不是已经实测的功能。${tags}`,
    };
  }
  if (isDocumentForensicsLike(text)) {
    return {
      title1: "科技公司最诚实的一句话：这个机器人，我们不用了",
      title2: "亚马逊停掉 Blue Jay，技术却没有白做",
      post1: `发布会会告诉你一个机器人如何诞生，更新记录才告诉你，它最后留下了什么。Blue Jay 已退出运营，但 Amazon 明确保留底层技术。产品可以停，能力不能白做。${tags}`,
      post2: `真正成熟的机器人公司，不是每个项目都必须活下来，而是敢让产品退出、让能力留下，也让官方没有解释的原因保持未知。${tags}`,
    };
  }
  if (isHardwareSubscriptionLike(text)) {
    return {
      title1: `AI 眼镜开始卖时长了？`,
      title2: `买下设备之后，AI 能力还属于你吗？`,
      post1: `AI 硬件订阅化真正值得警惕的，不是多一个月费，而是设备已经买下来了，最关键的能力却开始按额度分配。${tags}`,
      post2: `我更关心的不是 Meta 收不收费，而是 AI 硬件未来到底卖的是设备，还是持续续费的能力。${tags}`,
    };
  }
  if (isInterfaceShiftLike(text)) {
    return {
      title1: `AI 浏览器来了，网页可能不再是目的地`,
      title2: `浏览器战争下一回合：谁接管用户的问题？`,
      post1: `AI 浏览器真正改变的，不只是打开网页的方式，而是用户的问题先被谁接住。网页从目的地退成素材层，这件事对内容产业会很关键。${tags}`,
      post2: `过去搜索把你送到网页，现在 AI 入口先把答案端出来。入口变了，流量账本也会跟着变。${tags}`,
    };
  }
  if (isOrganizationCommentary(text)) {
    return {
      title1: "全网最容易学坏的一句话：DeepSeek 没有组织",
      title2: "别急着抄 DeepSeek：没有 KPI，不等于没有管理",
      post1: `DeepSeek 这次刷屏的，不只是一场内部发言，更是一句太容易被普通公司抄错的管理金句。擦掉组织图很容易，把共识、探索时间、聚焦和责任重新写回来，才是真成本。${tags}`,
      post2: `愿景可以替代一部分管理，但不能替代代价、边界和结果。别只学“没有组织”最省钱的那一半。${tags}`,
    };
  }
  if (isTechCritiqueLike(text)) {
    return {
      title1: `${subject}，让我警惕的不是技术，而是路线`,
      title2: `${subject}：看起来先进，不等于能交付`,
      post1: `这期不做简单吐槽。我更想讲的是，为什么有些科技产品会把“看起来像未来”的东西放到过高优先级。${tags}`,
      post2: `客户不会为发布会画面长期买单，客户只会为效率、成本、稳定交付和回本买单。${tags}`,
    };
  }
  if (isIpoLike(text)) {
    return {
      title1: `${subject}，谁在买未来，谁在承担价格？`,
      title2: `${subject}最该看的，不是热闹，是顺序`,
      post1: `越大的科技故事，越要先看事实、价格和谁承担未来。普通人最怕的不是错过，而是把信仰当收益。${tags}`,
      post2: `伟大的公司也可能有很贵的价格。先看懂谁先买、谁后买，再判断自己该站在哪里。${tags}`,
    };
  }
  return {
    title1: baseTitle || `${subject}，真正要看的不是热闹`,
    title2: `${subject}，它改变的是谁的位置？`,
    post1: `${subject}真正值得看的，不是又发生了什么，而是它改变了谁的选择、谁的成本和谁的下一步动作。${tags}`,
    post2: `${ending || axis} 这期从一个具体画面讲起，再看背后的商业账本。${tags}`,
  };
}

function buildShortTextCandidates(context, subject, axis, ending) {
  const tags = tagKeywords(context).join(" ");
  return {
    title1: `${subject}，我现在最想说的几个判断`,
    title2: `${subject}背后，真正变掉的不是热闹`,
    post1: `这篇不是长文，也不是口播稿，是一组现场之后的判断。重点不在把事情讲完，而在把旧规则为什么失效讲透。${tags}`,
    post2: `${ending || axis} 短图文的价值，是让读者读完以后知道自己该悄悄去干什么。${tags}`,
  };
}

function buildOps(context) {
  const subject = extractSubject(context.topic) || context.topic;
  const axis = quoteTitle(context.axis || "先看事实，再看价格，最后看谁承担风险");
  const ending = quoteTitle(context.ending || axis);
  const shortText = isShortTextTask(context);
  const ipo = isIpoLike(`${context.topic}\n${context.axis}\n${context.script}`);
  const hardwareSubscription = isHardwareSubscriptionLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const autonomousVehicle = isAutonomousVehicleCritiqueLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const critique = isTechCritiqueLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const documentForensics = isDocumentForensicsLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const agenticPhone = isAgenticPhoneLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const sportsLive = isSportsLiveCampaignLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);
  const organization = isOrganizationCommentary(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`);

  if (shortText) {
    const base = {
      shorttext: `标题《${subject}，我现在最想说的几个判断》；转发语“不是把事情讲完整，而是把判断打进去。”`,
      videohao: `从短图文中只拆 1-2 个最强判断做口播；必须重新做第一镜头和画面，不直接照读全文。`,
      xhs: `可拆成判断卡片：每页一个编号判断，首图抓“旧规则失效/新账本上桌”。`,
      gongzhonghao: `如扩成长文，必须另补事实链和推理链；不要把短图文直接加小标题变公众号。`,
      bilibili: `适合做“8 个判断逐条讲”长视频提纲，但需补案例和时间轴。`,
      douyin: `只取最锋利一条判断做前三秒，不搬运完整短图文。`,
      sediment: {
        style: "短图文是现场判断流：现场开头 + 6-10 个编号判断 + 概念命名 + 行动暗号；不得混入口播画面和公众号长文结构。",
        platform: "短图文负责截图传播；短视频负责可拍动作；公众号负责事实链。三者不能互相套模板。",
        case: `从 ${subject} 实测看，短图文包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildShortTextCandidates(context, subject, axis, ending) };
  }

  if (sportsLive) {
    if (isSportsTravelVlogLike(`${context.topic}\n${context.axis}\n${context.ending}\n${context.script}`)) {
      const base = {
        videohao: `标题《机票钱花了，才发现最好的位置在手机里》；封面“最佳位置，居然在手机里”`,
        xhs: `标题《花大价钱飞到决赛现场，屏幕前的人反而看得更清楚》；首图“人到现场了，细节在手机里”`,
        gongzhonghao: `标题《飞了半个地球去看世界杯决赛，我重新理解了现场与直播》`,
        bilibili: `标题《世界杯决赛纽约 Vlog：从出发前补课到终场竞猜》；简介强调真实行程、远座位三尺度和竞猜结果`,
        douyin: `前三秒“我到世界杯决赛现场看球了！结果机票钱花了，最好的位置居然在手机里。”`,
        sediment: {
          style: "赛事旅行 Vlog 按真实时间线消化商单：攻略、补赛、预约、竞猜和直播分别进入一个具体动作；远座位反差只做自嘲，不贬低现场。",
          platform: "视频号保留完整一天和现场/手机分工判断；短平台抓机票与最佳机位反差；竞猜成功必须由赛前时间证据和终场比分共同验证。",
          case: `从 ${subject} 实测看，运营包装要服务主轴：${axis}`,
        },
      };
      return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
    }
    const base = {
      videohao: `标题《为了看这场世界杯决赛，我进了两道门》；封面“共同记忆，应该有两道门”`,
      xhs: `标题《我在世界杯决赛现场，发现看球有两种入场方式》；首图“现场一扇门，手机一扇门”`,
      gongzhonghao: `标题《站在世界杯决赛闸机前，我重新理解了体育直播》`,
      bilibili: `标题《世界杯决赛现场实拍：一张球票与第二道入场门》；简介强调真实现场、观赛门槛、直播与社区关系`,
      douyin: `前三秒“为了听见这声嘀，我来到世界杯决赛现场。但这场比赛，其实有两道门。”`,
      sediment: {
        style: "体育赛事商单先让真实现场与用户障碍成立，再让平台成为第二道入口；卖点必须进入预约、观看、回看和球迷关系的动作链。",
        platform: "视频号保留现场重量和商业判断；短平台抓两道门的连续动作；客户 Logo、球星和比赛画面严格分层。",
        case: `从 ${subject} 实测看，运营包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (organization) {
    const base = {
      videohao: `标题《全网最容易学坏的一句话：DeepSeek 没有组织》；封面“没有组织，最容易学坏”`,
      xhs: `标题《别急着抄 DeepSeek 的“没有组织”》；首图“删掉 KPI 以后，谁对结果负责？”`,
      gongzhonghao: `标题《DeepSeek“没有组织”刷屏：普通公司最不该照抄的管理实验》`,
      bilibili: `标题《DeepSeek 没有组织？把梁文锋这句话的四笔成本算清楚》；简介强调来源边界、组织语境和普通公司照抄风险`,
      douyin: `前三秒“全网最容易学坏的一句话，可能不是 AI 怎么写代码，是 DeepSeek 没有组织。”`,
      sediment: {
        style: "组织与管理评论先拆刷屏金句的完整语境，再算共识、探索时间、聚焦和责任成本；不把少开会、取消 KPI 写成廉价管理鸡汤。",
        platform: "视频号用经营者视角讲机制和代价；短平台抓‘最容易学坏’的冲突；长平台补来源边界与适用条件。",
        case: `从 ${subject} 实测看，组织评论包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (agenticPhone) {
    const base = {
      videohao: `标题《AI 手机最该让你看见的，可能是它正在做什么》；封面“它走到哪一步了？”`,
      xhs: `标题《STEPX Neo 背后这块屏，我更关心它能不能交代》；首图“AI 行动，要有回执”`,
      gongzhonghao: `标题《智能体手机拿走行动权之后，怎样把每一步交代给用户？》`,
      bilibili: `标题《STEPX Neo 与 Step AOS：结果交互越主动，过程为什么越要可见？》；简介强调交互背屏、行动权和事实边界`,
      douyin: `前三秒“这条线走到付款，我把电掐了。”`,
      sediment: {
        style: "智能体手机包装不争首款，不复述生态名单；从一个独有硬件细节进入行动权、确认和可逆的产品判断。",
        platform: "视频号抓‘AI 正在做什么能否被看见’；短平台用付款骤停动作；长平台补结果交互和安全边界。",
        case: `从 ${subject} 实测看，运营包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (ipo) {
    const base = {
      videohao: `标题《${subject}，谁在买未来，谁在承担价格？》；封面“买未来，还是接未来？”`,
      xhs: `标题《${subject}，普通人先别急着追》；首图“先看懂谁在买单”`,
      gongzhonghao: `标题《${subject}的真正问题：不是热闹，而是谁承担未来价格》`,
      bilibili: `标题《${subject}：从能不能买，到谁在承担未来价格》；简介强调事实边界、价格和接盘顺序`,
      douyin: `前三秒“${subject}最值得看的，不是热闹，是谁最后买单。”`,
      sediment: {
        style: "IPO/财经热点通过审核后，运营包装应把“事实边界、价格、谁承担风险”拆成平台可读钩子。",
        platform: "视频号/B站/公众号可保留“承担未来价格”；小红书/抖音用“谁在买单”降风险。",
        case: `从 ${subject} 实测看，运营包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (documentForensics) {
    const base = {
      videohao: `标题《科技公司最诚实的一句话：这个机器人，我们不用了》；封面“产品退出，技术留下”`,
      xhs: `标题《亚马逊悄悄停掉了一台机器人》；首图“一行更新，改写整篇发布稿”`,
      gongzhonghao: `标题《亚马逊停掉 Blue Jay：一家公司如何让产品退出、能力留下》`,
      bilibili: `标题《亚马逊为什么停用 Blue Jay？我们只讲官方真正说了什么》；简介强调版本证据、未知边界和物理 AI 的退出机制`,
      douyin: `前三秒“科技公司最诚实的一句话：这个机器人，我们不用了。”`,
      sediment: {
        style: "官方口径发生变化时，标题抓具体变更，不写‘真正要看的不是热闹’等万能句；发布文案同时交代退出、保留和未知。",
        platform: "视频号用原话冲突和产业判断；小红书用‘悄悄停掉’抓发现感；长平台补版本、日期和事实边界。",
        case: `从 ${subject} 实测看，版本考古包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, "") };
  }

  if (hardwareSubscription) {
    const base = {
      videohao: `标题《AI 眼镜开始卖时长了？》；封面“买下设备，还是续费能力？”`,
      xhs: `标题《Meta 这副 AI 眼镜，真正让我警惕的不是订阅》；首图“每月 3 小时？”`,
      gongzhonghao: `标题《AI 硬件订阅化：买下设备之后，能力还属于你吗？》`,
      bilibili: `标题《AI眼镜开始按月卖能力？Meta Conversation Focus 争议真正说明了什么》；简介强调官方事实、订阅边界和 AI 硬件商业账本`,
      douyin: `前三秒“你买了一副 AI 眼镜，最有用的能力却开始按月给额度。”`,
      sediment: {
        style: "AI 硬件订阅化选题不能只写月费争议，要把“设备所有权”和“能力持续付费”拆成产品边界、用户账本和商业模式判断。",
        platform: "视频号/公众号可讲“买下设备之后，能力还属于你吗”；小红书/抖音用“每月 3 小时”“最有用能力按月给额度”抓冲突。",
        case: `从 ${subject} 实测看，AI 硬件订阅化包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (autonomousVehicle) {
    const base = {
      videohao: `标题《${subject}：没有踏板，不等于自动驾驶成熟》；封面“兜底从人转到系统”`,
      xhs: `标题《Cybercab 没有刹车踏板，我第一反应不是兴奋》；首图“少一个踏板，多一份责任”`,
      gongzhonghao: `标题《取消刹车踏板之后，Robotaxi 真正要证明什么？》`,
      bilibili: `标题《NHTSA 新规、Cybercab 上路：自动驾驶拿掉踏板后，谁来兜底？》；简介强调监管、产品责任和商业化账本`,
      douyin: `前三秒“没有刹车踏板，不是自动驾驶最难的地方。最难的是，系统能不能接住人的责任。”`,
      sediment: {
        style: "自动驾驶商业批评不要只写技术先进，要把“拿掉人类控制”翻译成责任、监管、安全基准和商业化账本。",
        platform: "视频号/公众号可讲“兜底从人转到系统”；小红书/抖音用“没有踏板，我第一反应不是兴奋”抓情绪。",
        case: `从 ${subject} 实测看，自动驾驶包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  if (critique) {
    const base = {
      videohao: `标题《${subject}，让我警惕的不是技术，而是路线》；封面“太着急像未来了”`,
      xhs: `标题《${subject}，我第一反应不是兴奋》；首图“看起来先进，不等于能交付”`,
      gongzhonghao: `标题《${subject}的真正问题：产品表达跑到了交付能力前面》`,
      bilibili: `标题《${subject}：从真实不适感，到产品错位和商业账本》；简介强调产品逻辑、客户买单和产业激励机制`,
      douyin: `前三秒“${subject}最值得警惕的，不是它不先进，而是它太着急像未来。”`,
      sediment: {
        style: "科技产业批评包装要主标题抓情绪，副标题或封面给观点；不要只吐槽，要落到产品错位、商业账本和产业激励。",
        platform: "视频号/公众号可保留“路线、交付、商业账本”；小红书/抖音用“第一反应不是兴奋”“太着急像未来”抓情绪。",
        case: `从 ${subject} 实测看，科技产业批评包装要服务主轴：${axis}`,
      },
    };
    return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
  }

  const base = {
    videohao: `标题《${subject}，真正要看的不是热闹》；封面“先看懂关键变化”`,
    xhs: `标题《${subject}，别只看表面热闹》；首图“3层看懂这件事”`,
    gongzhonghao: `标题《${subject}：真正值得看的问题》`,
    bilibili: `标题《${subject}：事实、争议和普通人该怎么看》；简介强调事实边界、用户疑问和结尾判断`,
    douyin: `前三秒“${subject}最值得看的，不是热闹，是它改变了谁的选择。”`,
    sediment: {
      style: "运营包装先把主轴翻译成用户问题，再拆成平台钩子。",
      platform: "长平台讲事实和判断，短平台讲疑问和冲突。",
      case: `本轮运营包装围绕主轴：${trimText(ending, 80)}`,
    },
  };
  return { ...base, videohaoCandidates: buildVideohaoCandidates(context, subject, axis, ending, quoteTitle(base.videohao)) };
}

function formatOpsSection(ops) {
  return [
    `## 运营包装`,
    ``,
    ...(ops.shorttext ? [`- 短图文：${ops.shorttext}`] : []),
    `- 视频号：${ops.videohao}`,
    `- 小红书：${ops.xhs}`,
    `- 公众号：${ops.gongzhonghao}`,
    `- B站：${ops.bilibili}`,
    `- 抖音：${ops.douyin}`,
    ``,
    `## 视频号发布候选`,
    ``,
    `- 标题候选1：${ops.videohaoCandidates.title1}`,
    `- 标题候选2：${ops.videohaoCandidates.title2}`,
    `- 发布文案1：${ops.videohaoCandidates.post1}`,
    `- 发布文案2：${ops.videohaoCandidates.post2}`,
    ``,
  ].join("\n");
}

function validateThemeIsolation(ops, context) {
  const source = `${context.topic}\n${context.axis}\n${context.script}`;
  const output = JSON.stringify(ops);
  const collisions = [
    { pattern: /Blue Jay|亚马逊|Amazon/i, allowed: /Blue Jay|亚马逊|Amazon/i.test(source), label: "Blue Jay/亚马逊" },
    { pattern: /SpaceX|马斯克/i, allowed: /SpaceX|马斯克/i.test(source), label: "SpaceX/马斯克" },
    { pattern: /Cybercab|NHTSA/i, allowed: /Cybercab|NHTSA/i.test(source), label: "Cybercab/NHTSA" },
    { pattern: /Conversation Focus|Meta AI 眼镜/i, allowed: /Conversation Focus|Meta AI 眼镜/i.test(source), label: "Meta AI 眼镜" },
  ];
  for (const collision of collisions) {
    if (!collision.allowed && collision.pattern.test(output)) throw new Error(`运营包装主题串题：出现无关 ${collision.label} 模板。`);
  }
  if (!isIpoLike(source) && /接盘|承担未来价格|买未来/.test(output)) {
    throw new Error("运营包装主题串题：非 IPO 选题出现交易模板语言。");
  }
  if (isSportsLiveCampaignLike(source) && /AI\s*浏览器|浏览器战争|搜索入口|网页可能不再是目的地/.test(output)) {
    throw new Error("运营包装主题串题：体育赛事商单误入 AI 浏览器模板。");
  }
}

function ensureSediment(workbench, ops) {
  return workbench
    .replace(/- 风格记忆：\s*$/m, `- 风格记忆：${ops.sediment.style}`)
    .replace(/- 平台记忆：\s*$/m, `- 平台记忆：${ops.sediment.platform}`)
    .replace(/- 案例沉淀：\s*$/m, `- 案例沉淀：${ops.sediment.case}`);
}

function replaceOps(workbench, opsSection) {
  const pattern = /## 运营包装\s*[\s\S]*?(?=\n## 本轮沉淀)/;
  if (!pattern.test(workbench)) throw new Error("工作台缺少 ## 运营包装 区块。");
  return workbench.replace(pattern, `${opsSection.trimEnd()}\n`);
}

function updateOnePageStatus(markdown) {
  return markdown
    .replace(/- 当前阶段：.*/, "- 当前阶段：运营包装已生成，等待发布包生成")
    .replace(/- 下一步：.*/, "- 下一步：运行发布包装工具生成分平台发布包，或先进行人工终审。");
}

function readAuthoredOps(input, context) {
  const data = JSON.parse(readText(path.resolve(input)));
  const hash = createHash("sha256").update(context.script).digest("hex");
  if (data.script_sha256 !== hash) throw new Error("发布包装必须绑定当前正文哈希。");
  const candidates = data.videohaoCandidates;
  for (const key of ["title1", "title2", "post1", "post2"]) {
    if (typeof candidates?.[key] !== "string" || !candidates[key].trim()) throw new Error(`缺少 ${key}`);
  }
  if (candidates.title1 === candidates.title2 || candidates.post1 === candidates.post2) throw new Error("发布候选不能重复。");
  if (!candidates.post1.includes("#") || !candidates.post2.includes("#")) throw new Error("发布文案需要 tag。");
  return { videohao: "", xhs: "", gongzhonghao: "", bilibili: "", douyin: "", ...data };
}

function opsRun(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.publish_ready && !args.force) throw new Error("该任务已经生成发布包；如需重做运营包装，请加 --force。");

  const review =
    extractSection(workbench, "审核", "迭代日志") ||
    extractSection(workbench, "审核", "终稿确认") ||
    extractSection(workbench, "审核", "运营包装");
  if (!/能否交付：\s*(通过|可以|是)(?:\s|$|[，。；,;])/.test(review)) {
    throw new Error("工作台尚未通过审核，不能生成运营包装。");
  }

  const script = extractFinalScript(workbench);
  if (script.length < 80) throw new Error("工作台还没有完整终稿，不能生成运营包装。");

  const editorSection = extractSection(workbench, "主编判断", "情报雷达");
  const context = {
    run_id: status.run_id || path.basename(runDir),
    topic: status.topic || path.basename(runDir),
    type: status.type || "",
    platforms: status.platforms || "",
    script,
    axis: extractLineValue(editorSection, "一句话主轴"),
    ending: extractLineValue(editorSection, "结尾判断"),
  };
  if (!args.input && status.agent_profile !== "legacy-pre-video") {
    throw new Error("正式发布包装由模型独立创作，请用 --input 存档；旧模板仅用于 legacy 对照。");
  }
  const ops = args.input ? readAuthoredOps(args.input, context) : buildOps(context);
  validateThemeIsolation(ops, context);
  const opsSection = formatOpsSection(ops);
  const updatedWorkbench = updateOnePageStatus(replaceOps(workbench, opsSection));
  const now = new Date().toISOString();

  if (args.write) {
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: "operations_ready",
      next_action: "运营包装已生成，可运行 publish.mjs 生成分平台发布包。",
      operations_ready: true,
      operations_platforms: ops.shorttext ? "短图文,视频号,小红书,公众号,B站,抖音" : "视频号,小红书,公众号,B站,抖音",
      publish_ready: false,
      publish_dir: "",
      publish_platforms: "",
      updated_at: now,
    });
  }

  return {
    run_id: context.run_id,
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    platforms: ops.shorttext ? ["短图文", "视频号", "小红书", "公众号", "B站", "抖音"] : ["视频号", "小红书", "公众号", "B站", "抖音"],
    shorttext: ops.shorttext || "",
    videohao: ops.videohao,
    xhs: ops.xhs,
    gongzhonghao: ops.gongzhonghao,
    bilibili: ops.bilibili,
    douyin: ops.douyin,
    videohao_title_1: ops.videohaoCandidates.title1,
    videohao_title_2: ops.videohaoCandidates.title2,
    videohao_post_1: ops.videohaoCandidates.post1,
    videohao_post_2: ops.videohaoCandidates.post2,
    ops_section: opsSection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}运营包装：${result.run_id}`);
  console.log(`平台：${result.platforms.join("、")}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.ops_section);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = opsRun(args);
  if (args.json) {
    const { ops_section: opsSection, ...summary } = result;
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
