#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  isFinancialMarketCommentary,
  isTechProductCritique,
} from "../lib/content-theme.mjs";
import {
  findCommercialClaimRisks,
  hasCommercialCallToAction,
  measureUngroundedCommercialBlock,
} from "../lib/review-commercial.mjs";
import { blindHash, formatBlindLine } from "../lib/blind-compare.mjs";
import { auditScriptConstraints, extractFinalScript, resolveSpokenCharTarget } from "../lib/script-integrity.mjs";
import { validateTransition, validateCheckpoints, getCurrentStage, loadStatus, updateStatus } from "../lib/state-machine.mjs";
import {
  stripVisualNotes,
  hasMechanicalFragmentation,
  checkOpeningClarity,
  checkParagraphLayers,
  hasProcessLanguage,
  hasTestMethodNarration,
} from "../lib/style-checks.mjs";
import { compareWithCore, measureFingerprint } from "../lib/style-fingerprint.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/review.mjs [任务目录或 run_id] [选项]

常用选项:
  --write       写入 workbench.md 和 status.json；不加时只预览
  --force       已进入发布状态时允许重新审核，并使旧运营/发布包失效
  --json        输出 JSON 摘要
  --threshold 80  通过分数线，默认 80

说明:
  读取单 Agentic 工作台首稿，按事实边界、主轴、结构节奏、画面可拍性和平台风险做审核，并决定通过、回主笔、回编导或回情报雷达。
  分数只查硬伤，不说明像不像潘越飞。像不像用 blind.mjs 做盲比；做过的话，结论会带进审核区块，只提示，不计分。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    write: false,
    force: false,
    json: false,
    help: false,
    threshold: 80,
  };

  const rest = [...argv];
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (item === "--force") args.force = true;
    else if (item === "--threshold") {
      const value = Number(rest.shift());
      if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error("--threshold 需要 0-100 的数字");
      args.threshold = value;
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

function hasPrimaryFact(radarSection) {
  return extractLinesBetween(radarSection, "- A 类事实：", "- B/C 类参考：").length > 0;
}

// 边界句。核心样本里老潘说边界很干脆，但用的是自己的话（“这套机制当然会制造泡沫”
// “说 AI 一上来就赚钱，那肯定不现实，骗人的”），不是“不构成投资建议”这种免责套话。
function hasCautionaryLanguage(script) {
  return /不能|不代表|不等于|不是事实|不能替代|不是投资建议|不写投资建议|复核|事实边界|不知道|没有证据|未说明|未公开|留白|泡沫|风险|不一定|未必|不现实|骗人|当然会|我不说|我不敢说|不敢保证|说不准/.test(script);
}

// 只有讲投资、估值、上市、监管这类话题时，才要求全篇至少有一句边界。
// 旧规则不分话题一律扣分，老潘圈定的 19 篇核心定稿有 9 篇会被扣。
function needsCautionaryLanguage(script) {
  return isFinancialMarketCommentary(script) || /IPO|上市|估值|融资|投资|股票|基金|监管|政策|收益|赚钱|理财/i.test(script);
}

function hasDangerousInvestmentLanguage(script) {
  // “冲进去”单独出现多半是在讲自己的经历（核心样本 087：“我差点以为冲进去的 100 块钱马上打水漂了”），
  // 只拦劝别人冲的说法。
  const riskyPhrases = ["建议买入", "值得买入", "可以买入", "一定会涨", "必涨", "稳赚", "确定收益", "保证收益", "闭眼买", "赶紧冲进去", "直接冲进去", "可以冲进去", "冲进去就", "冲进去吧"];
  for (const phrase of riskyPhrases) {
    let index = script.indexOf(phrase);
    while (index !== -1) {
      const prefix = script.slice(Math.max(0, index - 8), index);
      if (!/不|不能|不是|没有|无|别|避免/.test(prefix)) return true;
      index = script.indexOf(phrase, index + phrase.length);
    }
  }
  return false;
}

function hasInternalLabels(script) {
  return /事实候选｜|平台观点\/用户反馈｜|待核验信息｜|citation_class|A类可引用|B类仅参考|C类线索/.test(script);
}

function hasGenericAiLanguage(script) {
  return /在当今.{0,12}时代|随着.{0,18}不断发展|值得注意的是|不难发现|从某种意义上说|综上所述|让我们拭目以待|赋能|抓手|全方位闭环|颠覆性重塑/.test(script);
}

// 去AI味扫描。拦什么与 references/banned-words.md 第四节保持一致；改这里要同步改那一节。
function scanAiFlavor(script) {
  const hits = [];
  const fillerPhrases = ["值得一提的是", "从某种意义上说", "不可否认的是", "毋庸置疑", "不得不说", "众所周知", "毫无疑问", "综上所述", "总而言之", "由此可见", "基于以上分析"];
  for (const phrase of fillerPhrases) {
    if (script.includes(phrase)) hits.push(`填充套话「${phrase}」`);
  }
  const teachingPatterns = script.match(/这叫什么？这叫|说明什么？说明|看明白了吗|看到没有|你品一下|掰开了揉碎了|先说答案|先给你一个结论/g);
  if (teachingPatterns) hits.push(`科普区套话/自问自答老师腔（${[...new Set(teachingPatterns)].join("、")}）`);
  const youThinkPatterns = script.match(/你以为.{2,30}(?:实际上|其实)/g);
  if (youThinkPatterns && youThinkPatterns.length >= 2) hits.push(`「你以为A实际上B」句式出现 ${youThinkPatterns.length} 次，把读者当傻子`);
  const falseDeclaration = script.match(/意义重大|影响深远|其重要性不言而喻|引发了广泛的讨论/g);
  if (falseDeclaration) hits.push(`虚假宣告（${[...new Set(falseDeclaration)].join("、")}）只宣布重要性没有具体内容`);
  const adverbStack = script.match(/极其|极度|猛地|死死|狠狠|稳稳|仿佛|瞬间|紧接着/g);
  if (adverbStack && adverbStack.length >= 4) hits.push(`高频堆叠副词出现 ${adverbStack.length} 次（极其/极度/猛地/仿佛/瞬间类）`);
  return hits;
}

function hasUnqualifiedExtremeClaim(script) {
  const claims = /全球(?:第一|首个|首款|唯一|领先)|世界(?:第一|领先)|行业(?:第一|唯一)|史上(?:最|第一)|全网第一|绝对(?:安全|领先|有效)|百分之百(?:安全|有效|准确)|永久有效|彻底治愈|保证(?:效果|收益)/g;
  let match;
  while ((match = claims.exec(script))) {
    const prefix = script.slice(Math.max(0, match.index - 30), match.index);
    if (!/官方(?:称|宣布|资料|口径)|据.{0,12}(?:公告|报告|数据)|公司(?:称|宣布)|自称|号称|宣称|截至/.test(prefix)) return true;
  }
  return false;
}

// 对象感：老潘的要求是用“你”不用“大家”。真正要拦的是广播腔（“大家”比“你”多）；
// 一篇从头到尾讲“我”的稿子（核心样本 004、310）不算缺对象感。
function hasBroadcastAddress(script) {
  const youCount = (script.match(/你/g) || []).length;
  const broadcastCount = (script.match(/大家/g) || []).length;
  return broadcastCount >= 2 && broadcastCount > youCount;
}

// 开头有没有具体的东西：一个画面、一个数字、一句原话、一个“我”的动作或反应。
// 正则判断不了抓不抓人，这里只在什么具体东西都没有时给提示，不扣分；抓不抓人看“人群模拟”三问。
function hasConcreteOpening(opening) {
  return /（[^）]{4,}）|【[^】]{4,}】|[“"「]|\d|我|你们?看|你敢信|你猜|先别|等等|不对劲|出事了|停了|消失了/.test(String(opening || "").slice(0, 240));
}

function hasCurrentOriginalityAudit(visualSection) {
  return (
    /【风格执行】/.test(visualSection) &&
    /本题姿态：\S/.test(visualSection) &&
    /前 5 秒抓法：\S/.test(visualSection) &&
    /幽默来源：\S/.test(visualSection) &&
    /价值落点：\S/.test(visualSection) &&
    /风格偏离风险：\S/.test(visualSection) &&
    /【原创性审计】/.test(visualSection) &&
    /本题视觉锚点：\S/.test(visualSection) &&
    /母题来源：\S/.test(visualSection) &&
    /(?:三路发动机差异|场面来源与揭晓)：\S/.test(visualSection) &&
    /移植测试：\S/.test(visualSection) &&
    /近作表层去重：\S/.test(visualSection) &&
    /模板碰撞：\S/.test(visualSection) &&
    /审计结论：[^\n]*通过/.test(visualSection)
  );
}

function crossTopicEntityLeaks(script, sourceText) {
  const groups = [
    { pattern: /Blue Jay|亚马逊|Amazon/i, label: "Blue Jay/亚马逊" },
    { pattern: /SpaceX|马斯克/i, label: "SpaceX/马斯克" },
    { pattern: /Cybercab|NHTSA/i, label: "Cybercab/NHTSA" },
    { pattern: /Conversation Focus|Meta AI 眼镜/i, label: "Meta AI 眼镜" },
  ];
  // 串题是指旧选题的内容整段混进来。只提到一次名字（核心样本 015“打上了马斯克同款的司美”）
  // 是正常引用，交给 crossTopicEntityMentions 提示，不按串题处理。
  return groups
    .filter((group) => !group.pattern.test(sourceText) && countMatches(script, group.pattern) >= 2)
    .map((group) => group.label);
}

function countMatches(text, pattern) {
  return (String(text || "").match(new RegExp(pattern.source, "gi")) || []).length;
}

function crossTopicEntityMentions(script, sourceText) {
  return [
    { pattern: /Blue Jay|亚马逊|Amazon/i, label: "Blue Jay/亚马逊" },
    { pattern: /SpaceX|马斯克/i, label: "SpaceX/马斯克" },
    { pattern: /Cybercab|NHTSA/i, label: "Cybercab/NHTSA" },
    { pattern: /Conversation Focus|Meta AI 眼镜/i, label: "Meta AI 眼镜" },
  ]
    .filter((group) => !group.pattern.test(sourceText) && countMatches(script, group.pattern) === 1)
    .map((group) => group.label);
}

function inlineVisualNoteCount(script) {
  return (String(script || "").match(/（[^）]{4,}）/g) || []).length;
}

function isTechCritiqueLike(text) {
  return isTechProductCritique(text);
}

function isShortTextTask(task, script = "") {
  return /短图文|短文|判断清单|现场判断|判断流|short[-_\s]?text|shorttext/i.test(
    `${task.type || ""}\n${task.mode || ""}\n${task.platforms || ""}\n${task.topic || ""}\n${script}`,
  );
}

function numberedJudgmentCount(script) {
  return (String(script || "").match(/(?:^|\n)\s*(?:[1-9]|10)\s*(?=\n)/g) || []).length;
}

function shortTextOpeningOk(script) {
  return /最近|这段时间|看完|发完|去了|聊完|饭桌|访谈|私信|现场|材料|后劲|被问|共同焦虑/.test(
    String(script || "").slice(0, 420),
  );
}

function shortTextJudgmentSignalCount(script) {
  return (
    String(script || "").match(
      /不是.+而是|真正|过去|今天|未来|要么|别|不要|失效|塌|账本|信任|流量|周期|红利|场|位置变了|不划算/g,
    ) || []
  ).length;
}

function shortTextConceptCount(script) {
  return (
    String(script || "").match(/信任场|流量场|舆论场|账本|中间地带|超级个体|极轻组织|活人感|判断流|周期|旧世界|新变量/g) || []
  ).length;
}

function hasVideoOrLongformArtifacts(script) {
  return /（[^）]{4,}）|口播|这期视频|剪辑师|第一镜头|分镜|P0 必拍|P1 可找|P2 可替代|公众号发布包|【摘要】|小标题/.test(
    script,
  );
}

function hasRiskyGroupAttack(script) {
  return /(?:女人|男人|屌丝|NPC|越南人|日本人|韩国人|某地人|民族|地域).{0,12}(?:都|铁定|本质|天生|活该|完蛋)/.test(script);
}

function scoreShortTextReview({ script, radarSection, topic = "", task }) {
  const chars = cleanInline(script).length;
  const count = numberedJudgmentCount(script);
  const risks = [];
  const fixes = [];
  let score = 100;
  const entityLeaks = crossTopicEntityLeaks(script, `${topic}\n${radarSection}`);

  if (entityLeaks.length) {
    score -= 60;
    risks.push(`正文出现与本题事实包无关的旧选题实体：${entityLeaks.join("、")}，属于严重串题。`);
    fixes.push("废弃当前首稿，回到本题主轴、A 类事实和编导前置重写；不得局部替换公司名。 ");
  }

  if (chars < 900) {
    score -= 16;
    risks.push("短图文字数偏短，判断还没有形成密度。");
    fixes.push("扩到 1200-2200 字，优先补现场开头、编号判断和可截图句。");
  } else if (chars > 2600) {
    score -= 10;
    risks.push("短图文偏长，开始接近公众号长文。");
    fixes.push("压掉解释性长段，保留 6-10 个高密度判断。");
  }

  if (count < 6) {
    score -= 18;
    risks.push("编号判断不足，短图文形态不够鲜明。");
    fixes.push("改成 6-10 个独立编号判断，每段第一句先下判断。");
  } else if (count > 10) {
    score -= 8;
    risks.push("编号判断过多，读感接近散乱笔记。");
    fixes.push("合并相近判断，控制在 6-10 个。");
  }

  if (!shortTextOpeningOk(script)) {
    score -= 14;
    risks.push("开头缺少现场感或触发事件，像普通评论文章。");
    fixes.push("开头先写饭局、访谈、私信、出差、材料堆或共同焦虑。");
  }

  if (shortTextJudgmentSignalCount(script) < 10) {
    score -= 12;
    risks.push("判断密度不够，句子偏说明。");
    fixes.push("每个编号段第一句先下判断：谁的位置变了、哪条旧规则失效、代价由谁付。判断要带具体对象，不要靠固定句式凑。");
  }

  if (shortTextConceptCount(script) < 2) {
    score -= 8;
    risks.push("缺少可复用概念，读完不容易被转述。");
    fixes.push("给核心问题命名，比如信任场、判断账本、中间地带、旧世界失效。");
  }

  if (hasVideoOrLongformArtifacts(script)) {
    score -= 18;
    risks.push("短图文里混入短视频或公众号长文痕迹。");
    fixes.push("删除括号画面、口播、分镜、摘要、小标题等痕迹，只保留现场开头和编号判断。");
  }

  if (hasRiskyGroupAttack(script)) {
    score -= 18;
    risks.push("锋利表达可能落到无辜群体，存在传播和伦理风险。");
    fixes.push("把刀锋改回商业模式、平台机制、组织惯性和旧路径依赖。");
  }

  if (hasDangerousInvestmentLanguage(script)) {
    score -= 28;
    risks.push("稿件出现类似投资建议或确定收益的表达。");
    fixes.push("删除买卖建议、确定涨跌和收益承诺。");
  }

  if (hasInternalLabels(script) || hasProcessLanguage(script)) {
    score -= 10;
    risks.push("正文残留内部工作流或情报标签。");
    fixes.push("把内部标签改成读者能理解的事实边界和现场判断。");
  }

  if (task.mode === "deep" && !hasPrimaryFact(radarSection)) {
    score -= 22;
    risks.push("深度短图文没有 A 类事实底稿，不能进入正式交付。");
    fixes.push("回情报雷达补 A 类或强 B 类来源。");
  }

  if (/IPO|上市|估值|投资|股票|价格|政策|监管|月费|订阅/.test(script) && !hasCautionaryLanguage(script)) {
    score -= 8;
    risks.push("高风险事实没有足够边界提示。");
    fixes.push("补一句边界：能确认的事实归事实，平台观点和情绪只能作参考。");
  }

  const scoreSafe = Math.max(0, Math.min(100, score));
  if (!risks.length) risks.push("短图文辨识度成立，发布前仍需人工复核事实和锋利表达边界。");
  if (!fixes.length) fixes.push("发布前检查是否有更强标题和更稳的行动暗号。");

  return {
    score: scoreSafe,
    risks,
    fixes,
    visual_note: "短图文不检查画面可拍性；必须保持和短视频口播、公众号长文的形态区隔。",
    style_note: count >= 6 ? "现场判断流成立，重点看金句密度和事实边界。" : "现场判断流不足，需补编号判断。",
    content_type: "short_text_judgment_flow",
  };
}

function hasProductTranslation(script) {
  return (
    /产品|预期|能力|错位|表达|外观|能力边界|交付/.test(script) &&
    /表面问题|真正的问题|问题(?:出在|在于|是|就是)|卡在|差在|错位|跑到了.{0,12}前面|答应了|做不到|没做到|不是.+而是/.test(script)
  );
}

function hasCommercialLedger(script) {
  return /客户|用户/.test(script) && /买单|效率|成本|稳定|交付|ROI|回本|复购|规模化/.test(script);
}

function hasIndustryIncentive(script) {
  return /资本|媒体|观众|平台|行业|产业|市场/.test(script) && /奖励|展示|传播|故事|生产性|可生产|可交付/.test(script);
}

function visualRowCount(visualSection) {
  return visualSection
    .split("\n")
    .filter((line) => /^\|/.test(line) && !/---/.test(line))
    .length;
}

function hasActionableVisualLanguage(visualSection) {
  return /实拍|录屏|截图|现场|特写|分屏|快切|字幕|花字|镜头|素材|官方|客户|数据|图表|反应|动效|B-roll|打码|第一视角/.test(
    visualSection,
  );
}

function hasFinishedVideoBlueprint(visualSection) {
  return (
    /【主创总控】/.test(visualSection) &&
    /【创意发散】/.test(visualSection) &&
    /【创意决策】/.test(visualSection) &&
    /标志性场面：\S/.test(visualSection) &&
    /贯穿母题：\S/.test(visualSection) &&
    /最后一个画面：\S/.test(visualSection) &&
    /核心证据发动机：\S/.test(visualSection) &&
    /导演模型：\S/.test(visualSection) &&
    /可视命题：\S/.test(visualSection) &&
    /情绪曲线：\S/.test(visualSection) &&
    /三层证据链：\S/.test(visualSection) &&
    /美术世界：\S/.test(visualSection) &&
    /表演调度：\S/.test(visualSection) &&
    /剪辑节拍：\S/.test(visualSection) &&
    /剪辑论证：\S/.test(visualSection) &&
    /声音母题：\S/.test(visualSection) &&
    /视觉兑现：\S/.test(visualSection) &&
    /中段兑现：\S/.test(visualSection)
  );
}

function scoreVisualDesign(visualSection, script, profile = "legacy-pre-video") {
  const risks = [];
  const fixes = [];
  let delta = 0;
  let note = "已给出可执行画面设计，发布前确认素材可取得。";

  if (!visualSection || !/视觉主轴：\S|第一镜头：\S/.test(visualSection)) {
    delta -= 10;
    risks.push("缺少编导画面设计，剪辑师拿到稿子后不知道第一镜头、素材优先级和分镜。");
    fixes.push("先补画面设计：视觉主轴、第一镜头、分镜表、P0/P1/P2 素材缺口。");
    note = "缺少编导画面设计。";
    return { delta, risks, fixes, note };
  }

  if (profile === "current" && !hasCurrentOriginalityAudit(visualSection)) {
    delta -= 30;
    risks.push("current Agent 缺少本题风格执行或原创性审计，无法证明画面不是关键词模板生成。 ");
    fixes.push("补本题视觉锚点、母题来源、三路发动机差异、移植测试、近作表层去重和模板碰撞，并明确审计通过。 ");
  }

  const rows = visualRowCount(visualSection);
  if (rows < 5) {
    delta -= 5;
    risks.push("画面设计没有形成完整分镜表。");
    fixes.push("至少补开场、铺垫、转译、证明、判断、收尾 6 个镜头段。");
  }

  if (!hasActionableVisualLanguage(visualSection)) {
    delta -= 6;
    risks.push("画面备注偏抽象，缺少实拍、录屏、截图、现场、分屏、花字等可执行动作。");
    fixes.push("把每段画面备注改成具体拍法：谁出镜、拍什么、用什么素材、怎么转场。");
  }

  if (!/【主创总控】/.test(visualSection) || !/【(?:创意发散|强场面直入)】/.test(visualSection) || !/【创意决策】/.test(visualSection)) {
    delta -= 9;
    risks.push("没有完成主创总控、三路创意发散和创意决策，当前仍是选完观点后补分镜。");
    fixes.push("在主笔动笔前先给行动实证、人物纪录、观念场面三条互斥路线，再按独特性、图文统一、情绪真实、证据、制作和注意力选出主路线。 ");
  }

  if (!/标志性场面：\S/.test(visualSection) || !/贯穿母题：\S/.test(visualSection) || !/最后一个画面：\S/.test(visualSection)) {
    delta -= 8;
    risks.push("缺少标志性场面、贯穿母题或最后一个画面，成片可能有素材但没有可被复述的视觉记忆。");
    fixes.push("先设计一个别人能用一句话复述的代表性场面，再让同一母题在开场、中段和结尾改变含义。 ");
  }

  if (!/核心证据发动机：\S/.test(visualSection) || !/画面比口播多说什么：\S/.test(visualSection)) {
    delta -= 5;
    risks.push("画面没有独立的信息任务或核心证据发动机，容易只是逐句复述口播。");
    fixes.push("明确画面要提前揭示、制造反差还是保留人物反应，并锁定贯穿全片的主证据。 ");
  }

  if (!/导演模型：\S/.test(visualSection) || !/可视命题：\S/.test(visualSection)) {
    delta -= 5;
    risks.push("编导没有选择导演模型或锁定可视命题，画面仍可能是脚本写完后的素材拼贴。");
    fixes.push("先选择可玩实验、物件纪录、关系情境、个人宣言、批判对照或证据评论模型，并把主轴压成一个可拍动作。 ");
  }

  if (!/情绪曲线：\S/.test(visualSection) || !/剪辑节拍：\S/.test(visualSection)) {
    delta -= 4;
    risks.push("缺少情绪曲线或剪辑节拍，整片容易只有一种速度和一种情绪。");
    fixes.push("补情绪起点、转折和终点，并明确前 8 秒三击、中段循环、视觉重置和结尾停留。 ");
  }

  if (!/美术世界：\S/.test(visualSection) || !/表演调度：\S/.test(visualSection) || !/剪辑论证：\S/.test(visualSection)) {
    delta -= 7;
    risks.push("美术、人物调度或剪辑仍停留在素材层，没有共同承担核心观点。");
    fixes.push("为本题单独确定空间、材质、人物动作和因果剪辑；不能只列录屏、截图和 B-roll。 ");
  }

  if (!/三层证据链：\S/.test(visualSection) || !/真人反应：\S/.test(visualSection)) {
    delta -= 5;
    risks.push("缺少三层证据链或真人反应，产品录屏和观点没有落到真实的人与现场。");
    fixes.push("补潘越飞本人、真实人物/现场、屏幕/数据/官方资料三层证据，并安排未经编造的真人反应或真实结果。 ");
  }

  if (!/版式策略：\S/.test(visualSection) || !/屏幕可读性：\S/.test(visualSection)) {
    delta -= 3;
    risks.push("缺少动态版式或屏幕可读性规则，横向截图在竖屏里可能只出现却看不清。");
    fixes.push("补开场、人物、证据、判断四种版式状态；一屏只证明一句话、一个数字或一个动作。 ");
  }

  if (!/9:16/.test(visualSection) || !/(?:70%|60%)/.test(visualSection)) {
    delta -= 4;
    risks.push("竖屏构图没有有效画面占比约束，人物和证据仍可能被固定横屏框与大面积留黑压小。");
    fixes.push("按原生 9:16 设计，有效叙事画面目标约 70%、不得长期低于 60%；证据段允许全屏破壳。 ");
  }

  if (!/声音策略：\S/.test(visualSection) || !/收尾停顿：\S/.test(visualSection)) {
    delta -= 2;
    risks.push("声音和收尾没有设计，情绪峰谷可能被连续 BGM 和快速切换抹平。");
    fixes.push("补现场原声/静音节点，并给结尾的人、物件或动作留 6-10 秒稳定停顿。 ");
  }

  if (!/声音母题：\S/.test(visualSection) || !/视觉兑现：\S/.test(visualSection) || !/中段兑现：\S/.test(visualSection)) {
    delta -= 6;
    risks.push("创意没有贯穿声音、中段和结尾，可能只在前 15 秒成立，随后退回产品说明。");
    fixes.push("让声音母题出现三次；中段每 25-35 秒兑现一次结果或关系变化；结尾把开场母题转化为真实结果。 ");
  }

  if (!/近作去重：\S/.test(visualSection) || !/被淘汰的套路：\S/.test(visualSection)) {
    delta -= 4;
    risks.push("没有做近作去重和套路淘汰，容易重复固定黑蓝壳、横屏内容框与口播截图循环。");
    fixes.push("对照近期成片，明确本题不用什么旧视觉套路，以及这一条新增什么独有母题。 ");
  }

  if (!/素材缺口|P0 必拍|P1 可找|P2 可替代/.test(visualSection)) {
    delta -= 4;
    risks.push("画面设计没有素材优先级，容易落地时临时找素材。");
    fixes.push("补 P0 必拍、P1 可找、P2 可替代三层素材清单。");
  }

  if (/商业账本|ROI|回本|效率|成本|交付|数据|估值|财报/.test(script) && !/数据|图表|账本|截图|来源|官方/.test(visualSection)) {
    delta -= 4;
    risks.push("商业判断没有对应的证据画面。");
    fixes.push("给商业账本段补数据图表、来源截图或一张四格账本。");
  }

  if (delta >= 0 && hasFinishedVideoBlueprint(visualSection)) {
    note = "主创总控、创意决策、标志性场面、贯穿母题、证据发动机和完整导演执行均已形成。";
  } else if (delta < 0) note = risks[0];
  return { delta, risks, fixes, note };
}

function scoreReview({
  script,
  editorSection,
  radarSection,
  visualSection = "",
  topic = "",
  task = {},
  profile = "legacy-pre-video",
  writerSource = "",
  constraintAudit = {},
  constraints = {},
}) {
  if (isShortTextTask(task, script)) {
    return scoreShortTextReview({ script, radarSection, topic, task });
  }

  const axis = extractLineValue(editorSection, "一句话主轴");
  const gate = extractLineValue(radarSection, "gate");
  const isCritique = isTechCritiqueLike(`${topic}\n${axis}\n${script}`);
  const spokenChars = constraintAudit.metrics?.spoken_chars ?? stripVisualNotes(script).length;
  const inlineVisuals = constraintAudit.metrics?.visual_note_count ?? inlineVisualNoteCount(script);
  // 正文（口播 + 画面备注，不含标题、发布文案）。看开头和段落的检查用它。
  const body = constraintAudit.metrics?.body_text || script;
  const risks = [];
  const fixes = [];
  // 提示：不扣分、不参与去向判断，只写进审核区给主笔和主控看。
  const notes = [];
  let score = 100;
  const entityLeaks = crossTopicEntityLeaks(script, `${topic}\n${editorSection}\n${radarSection}`);

  if (constraintAudit.locks?.required && !constraintAudit.locks.ok) {
    score -= 100;
    const failed = constraintAudit.locks.failures.map((item) => `${item.id}:${item.status}`).join("、");
    risks.push(`已录原音或锁定文本被改动、遗漏、重复或调序：${failed}。`);
    fixes.push("恢复 constraints.json 中的锁定原文；只有用户明确说“更新原音/以新版为准”时才能更新锁段。 ");
  }

  if ((constraintAudit.metrics?.malformed_visual_note_count || 0) > 0) {
    score -= 10;
    risks.push("存在未闭合或错位的独立画面括号，口播字数无法可靠计算。 ");
    fixes.push("先修复画面括号，再重新计算口播、画面和时长。 ");
  }

  if (entityLeaks.length) {
    score -= 60;
    risks.push(`正文出现与本题事实包无关的旧选题实体：${entityLeaks.join("、")}，属于严重串题。`);
    fixes.push("废弃当前首稿，回到本题主轴、A 类事实和编导前置重写；不得局部替换公司名。 ");
  }

  const entityMentions = crossTopicEntityMentions(script, `${topic}\n${editorSection}\n${radarSection}`);
  if (entityMentions.length) {
    notes.push(`正文提到了 ${entityMentions.join("、")}，本题的主轴和事实包里没有。只提了一次，按正常引用处理；确认不是上一条选题残留的句子。`);
  }

  if (profile === "current" && writerSource !== "authored-input") {
    score -= 30;
    risks.push("current Agent 的主笔不是基于文风、事实和编导前置共创的正文，而是旧自动模板。 ");
    fixes.push("读取 voice.md、风格宪法、事实包和编导前置重写，再用 draft.mjs --input 写回工作台。 ");
  }

  // 口播字数：目标 1200 左右。和主笔（draft.mjs）共用一套口径：硬线之外才扣分，
  // 建议区间之外只提示。核心样本 19 篇口播 866–1497，旧的“不在 1000–1200 就扣”会扣到其中 15 篇。
  const charTarget = resolveSpokenCharTarget(constraints);
  if (spokenChars < charTarget.hard_min) {
    score -= 20;
    risks.push(`口播只有 ${spokenChars} 字，目标 ${charTarget.target} 字左右，低于 ${charTarget.hard_min} 字撑不起一条完整的片子。`);
    fixes.push(`补到 ${charTarget.min} 字以上。补的是东西：一个过程里的小瞬间、一句别人的原话、一句说清边界的话；不要靠解释和重复凑字。`);
  } else if (spokenChars > charTarget.hard_max) {
    score -= 12;
    risks.push(`口播 ${spokenChars} 字，目标 ${charTarget.target} 字左右，超过 ${charTarget.hard_max} 字。`);
    fixes.push(`压到 ${charTarget.soft_max} 字以内。先删重复解释和功能罗列，不动锁定原音、小瞬间和收尾。`);
  } else if (spokenChars < charTarget.min || spokenChars > charTarget.soft_max) {
    notes.push(`口播 ${spokenChars} 字，在建议区间 ${charTarget.min}-${charTarget.soft_max} 之外（目标 ${charTarget.target} 左右）。不扣分，确认是本题需要而不是没写透或没收住。`);
  }

  if (constraintAudit.budget?.configured && !constraintAudit.budget.available) {
    score -= 8;
    risks.push("内容预算已配置，但找不到品牌进入锚点，无法核算现场洞察与品牌内容比例。 ");
    fixes.push("更新 constraints.json 的 brand_start_anchor，使其与终稿品牌正式进入的第一句完全一致。 ");
  } else if (constraintAudit.budget?.available && constraintAudit.budget.failed) {
    score -= 18;
    risks.push(
      `内容预算失衡：品牌及产品段约占 ${(constraintAudit.budget.brand_ratio * 100).toFixed(1)}%，超过本项目约束。`,
    );
    fixes.push("回方案大纲重新分配公共洞察、过桥和品牌证明；锁定原音不可删时，优先增加或重构可编辑的现场洞察，并允许按用户授权适度放宽字数。 ");
  }

  // 画面备注：核心样本中位 11 条，最少 0 条（个人宣言 096、热点评论 310），最多 31 条（003）。
  // 条数不设上下限，只在明显异常时提示。
  if (inlineVisuals === 0) {
    notes.push("终稿没有一条画面备注。个人宣言、纯观点稿可以不写；实测、探访、商单稿要把关键镜头写进稿子里。");
  } else if (spokenChars > 0 && inlineVisuals / spokenChars > 0.025) {
    notes.push(`画面备注 ${inlineVisuals} 条，平均不到 40 个字一条，比核心样本里最密的一篇还密。确认每条都是要拍的镜头，不是给口播配图。`);
  }

  if (/（画面：/.test(script)) {
    notes.push("画面备注不用写“画面：”前缀，括号里直接写拍什么。");
  }

  if (!axis) {
    score -= 10;
    risks.push("工作台没有锁定主轴，无法评审是否跑题。");
    fixes.push("先补内部主轴，不要求口播复述。");
  } else if (!script.includes(axis.replace(/[。.!！?？]+$/g, ""))) {
    notes.push("内部主轴未逐字出现，不扣分。主编须从口播摘出具体证据和判断，确认两者能推出主轴；不能则退回对应段，不把策划句塞进口播。");
  }

  if (!hasPrimaryFact(radarSection)) {
    score -= 28;
    risks.push("没有 A 类事实底稿，不能进入正式交付。");
    fixes.push("回情报雷达补 A 类或强 B 类来源。");
  }

  if (/阻塞/.test(gate)) {
    score -= 25;
    risks.push("情报 gate 为阻塞，事实链不足。");
    fixes.push("先完成情报雷达补采，再重写。");
  } else if (/谨慎可用/.test(gate)) {
    score -= 5;
    risks.push("情报 gate 为谨慎可用，正式发布前仍需复核关键事实。");
  }

  if (hasDangerousInvestmentLanguage(script)) {
    score -= 28;
    risks.push("稿件出现类似投资建议或确定收益的表达。");
    fixes.push("删除买卖建议、确定涨跌和收益承诺。");
  }

  if (needsCautionaryLanguage(script) && !hasCautionaryLanguage(script)) {
    score -= 10;
    risks.push("讲到投资、估值、赚钱或监管，但全篇没有一句边界。");
    fixes.push("用自己的话补一句边界：哪些是确认的事实，哪些是我的判断，哪里可能有泡沫或风险。不要写免责套话。");
  }

  if (hasInternalLabels(script)) {
    score -= 6;
    risks.push("正文里残留情报雷达内部标签。");
    fixes.push("把内部标签改成观众能听懂的来源描述。");
  }

  if (hasProcessLanguage(script)) {
    score -= 14;
    risks.push("正文里残留工作流口吻，像测试稿或内部说明，不像成片口播。");
    fixes.push("删掉“这版稿子/我会分三层/情报雷达提醒”等内部语言，改成镜头、判断和商业账本直接推进。");
  }

  if (hasTestMethodNarration(script)) {
    score -= 12;
    risks.push("口播里出现了测试方法和失败预案的自述，观众会以为在看一份测试方案。");
    fixes.push("把“我要做个压力测试/不预写答案/失败了也保留/实测后锁稿”这类内容移到拍摄备注，口播只留真实问题、操作、回答和人的反应。");
  }

  if (hasGenericAiLanguage(script)) {
    score -= 10;
    risks.push("正文出现通用 AI 腔或咨询黑话，潘越飞的个人判断被平均化。 ");
    fixes.push("删掉空泛趋势句和咨询词，改成真实观感、具体动作、产品翻译和商业账本。 ");
  }

  const aiFlavorHits = scanAiFlavor(script);
  if (aiFlavorHits.length) {
    score -= Math.min(12, aiFlavorHits.length * 4);
    risks.push(`AI 味信号：${aiFlavorHits.join("；")}。`);
    fixes.push("按 references/banned-words.md 逐项修复：套话直接删，老师腔删掉提问直接陈述，堆叠的副词换成具体动作。");
  }

  const openingClarity = checkOpeningClarity(body);
  if (!openingClarity.ok) {
    score -= 8;
    risks.push(`开头清晰度不达标：${openingClarity.reason}。`);
    fixes.push("可以先甩结果、动作或一句原话，但前几句里要让人知道这是谁、干了件什么事；不要一直吊着不说。");
  }

  const paragraphLayers = checkParagraphLayers(body);
  if (!paragraphLayers.ok) {
    notes.push(`中段有 ${paragraphLayers.thin.length} 处未命中动作/事实词表，例如「${paragraphLayers.thin[0] || ""}」。仅提示：连读前后段判断有无信息增量，不按词表改稿或扣分。`);
  }

  const ungroundedCommercialChars = measureUngroundedCommercialBlock(script, {
    brandTerms: constraints.brand_terms || [],
  });
  const hasCommercialCta = hasCommercialCallToAction(script);
  // “客户”是普通产业稿里的高频业务词，不能仅凭正文或编导说明就把任务
  // 判成商单。这里只读取任务类型和选题里明确的传播意图，避免旧的产业批评稿
  // 被品牌比例规则误伤。
  const clientCampaign = /client|客户商单|客户传播|商单|品牌商单|品牌传播|活动传播|探展/i.test(
    `${task.type || ""}\n${topic}`,
  );
  if (hasCommercialCta && ungroundedCommercialChars > 220) {
    score -= ungroundedCommercialChars > 360 ? 24 : 12;
    risks.push(
      `品牌进入后出现约 ${ungroundedCommercialChars} 字连续产品表达，现场内容与客户信息被切成前后两段。`,
    );
    fixes.push(
      "把必须说信息拆回真实动作链：每个卖点由一个现场问题触发，并在一到两句内回到人物、动作或情绪；平台账本和 CTA 只保留短段。",
    );
  } else if (clientCampaign && ungroundedCommercialChars > 320) {
    score -= ungroundedCommercialChars > 500 ? 14 : 8;
    risks.push(
      `即使没有购买或下载 CTA，品牌进入后仍有约 ${ungroundedCommercialChars} 字连续产品表达，公共内容可能被压成广告前缀。`,
    );
    fixes.push("做“删除品牌测试”：去掉产品段后，现场观察仍应独立成立；再把每个卖点绑定一个现场问题、人物反应或可见结果。 ");
  }

  const commercialClaimRisks = findCommercialClaimRisks(script);
  if (commercialClaimRisks.length) {
    // 只在商单里按风险扣分。自选题里“我老婆嘲讽我被智商税了”（核心样本 025）是自嘲，不是贬损竞品。
    if (clientCampaign || hasCommercialCta) {
      score -= 12;
      risks.push(`商单高风险表达：${commercialClaimRisks.join("、")}；需要品牌/法务确认并避免指向可识别竞品。`);
      fixes.push("锁定原音不得偷偷改；非锁定文案优先改成可证明的现场体验。画面和花字不得升级为“零反光、唯一、真正千帧”等新断言。 ");
    } else {
      notes.push(`正文有“${commercialClaimRisks.join("、")}”这类说法。不是商单不扣分；如果说的是自己或自己被吐槽没问题，指向可识别的品牌要有依据。`);
    }
  }

  if (hasBroadcastAddress(script)) {
    score -= 6;
    risks.push("“大家”比“你”多，读感偏广播或报告。 ");
    fixes.push("把“大家”换成对一个人说话的“你”，或者直接删掉称呼。 ");
  }

  if (!hasConcreteOpening(body)) {
    notes.push("开头几句里没有画面、数字、原话，也没有“我”的动作或反应。回到核心样本看开头：先甩一个结果或动作，再自己打个折。");
  }

  if (hasMechanicalFragmentation(script)) {
    notes.push("几乎全是 7 个字以内的碎句。短句打点没问题，但中段要有几句完整的话把因果说透。");
  }

  if (hasUnqualifiedExtremeClaim(script)) {
    // 广告法管的是广告。商单稿按广告法扣分；自选题里的“史上最大 IPO”是事实表述，只提示要有出处。
    if (clientCampaign || hasCommercialCta) {
      score -= 16;
      risks.push("商单正文出现未经归因的极限词、唯一性或效果承诺，存在广告法与平台风险。 ");
      fixes.push("删除极限表达，或改成有明确主体、时间和来源的官方口径；需要品牌方书面确认。 ");
    } else {
      notes.push("正文有“全球第一/史上最”这类极限表述。不是商单不按广告法扣分，但要有明确出处，说不清出处就改掉。");
    }
  }

  if (isFinancialMarketCommentary(script) && !/涨|买|价格|风险|事实|复核/.test(script) && !hasCautionaryLanguage(script)) {
    score -= 8;
    risks.push("财经选题缺少风险或价格意识。");
    fixes.push("补事实、价格、风险三层判断。");
  }

  if (isCritique && !hasProductTranslation(script)) {
    score -= 12;
    risks.push("科技产业批评只有情绪，没有把观感翻译成产品问题。");
    fixes.push("把不适感说成一个具体的产品问题：它答应了什么、实际交付了什么、差在哪一步。");
  }

  if (isCritique && !hasCommercialLedger(script)) {
    score -= 12;
    risks.push("科技产业批评缺少商业账本。");
    fixes.push("补客户为什么买单：效率、成本、稳定交付、ROI、复购或规模化。");
  }

  if (isCritique && !hasIndustryIncentive(script)) {
    score -= 8;
    risks.push("科技产业批评没有上升到行业激励机制。");
    fixes.push("补资本、媒体和平台为什么奖励可展示性，以及市场为什么需要可生产性。");
  }

  const visual = scoreVisualDesign(visualSection, script, profile);
  score += visual.delta;
  risks.push(...visual.risks);
  fixes.push(...visual.fixes);

  // 风格指纹：和老潘圈定的核心样本对照，只提示。
  const fingerprint = compareWithCore(measureFingerprint(script));

  const scoreSafe = Math.max(0, Math.min(100, score));
  if (!risks.length) risks.push("主要风险可控，仍需人工复核发布前事实。");
  if (!fixes.length) fixes.push("发布前补最终事实复核和平台敏感表达检查。");

  return {
    score: scoreSafe,
    risks,
    fixes,
    notes,
    style_fingerprint: fingerprint,
    visual_note: visual.note,
    spoken_chars: spokenChars,
    lock_audit: constraintAudit.locks || { required: false, ok: true, checked: 0 },
    content_budget: constraintAudit.budget || { configured: false, available: false },
  };
}

function decideDestination(review, threshold) {
  const needsRadar = review.risks.some((risk) => /没有 A 类事实|gate 为阻塞|事实链不足/.test(risk));
  const needsWriterReset = review.risks.some((risk) =>
    /严重串题|旧选题实体|锁定文本被改动|锁定原音|内容预算失衡/.test(risk),
  );
  const needsVisual = review.risks.some((risk) =>
    /主创|创意|编导|画面|分镜|素材优先级|素材缺口|证据画面|证据发动机|导演模型|可视命题|标志性场面|贯穿母题|情绪曲线|剪辑|证据链|真人反应|美术|调度|版式|竖屏|屏幕可读性|声音|收尾/.test(risk),
  );
  if (needsRadar) return "radar_followup";
  if (needsWriterReset) return "writer_revision";
  if (review.content_type === "short_text_judgment_flow") return review.score >= threshold ? "ready_for_delivery" : "writer_revision";
  if (needsVisual) return "visual_revision";
  if (review.score >= threshold) return "ready_for_delivery";
  return "writer_revision";
}

function formatReviewSection(review, destination) {
  const passed = destination === "ready_for_delivery";
  const destinationLabel = {
    ready_for_delivery: "ready_for_delivery",
    writer_revision: "writer_revision",
    visual_revision: "visual_revision",
    radar_followup: "radar_followup",
  }[destination];

  return [
    `## 审核`,
    ``,
    `- 能否交付：${passed ? "通过" : "不通过"}`,
    `- 分数：${review.score}`,
    `- 最大风险：${review.risks[0]}`,
    `- 必改项：${passed ? "发布前复核关键事实和平台敏感表达。" : review.fixes[0]}`,
    `- 去向：${destinationLabel}`,
    `- 事实边界：${review.risks.find((risk) => /事实|gate|A 类/.test(risk)) || "已提醒发布前复核事实。"}`,
    `- 风格节奏：${
      review.content_type === "short_text_judgment_flow"
        ? review.style_note
        : review.score >= 80
          ? "主轴清楚，节奏可进入下一步。"
          : "需要主笔根据必改项收束表达。"
    }`,
    `- 画面可拍性：${review.visual_note}`,
    `- 平台风险：${review.risks.find((risk) => /投资|收益|买入|涨|极限词|广告法|效果承诺|商单高风险|竞品|法务/.test(risk)) || "未发现明显买卖建议或极限词，但仍需按平台规则复核。"}`,
    `- 口播字数：${review.spoken_chars ?? "未计算"}`,
    ...(review.style_fingerprint
      ? [
          `- 风格指纹（对照核心样本，只提示不计分）：${review.style_fingerprint.summary}`,
          review.blind_line || formatBlindLine(null),
        ]
      : []),
    ...(review.notes?.length ? [`- 提示（不扣分）：${review.notes.join("；")}`] : []),
    `- 人群模拟：代入 40 岁以上视频号普通用户回答三问——前 5 秒停不停、评论区会说什么（原话）、会转发给谁配什么话。此项由主控 Agentic 在审核时填写，三问答不出或明显不成立时判对象感失效，打回主笔。`,
    `- 锁定内容：${
      review.lock_audit?.required
        ? `${review.lock_audit.ok ? "通过" : "失败"}（${review.lock_audit.matched || 0}/${review.lock_audit.checked || 0}）`
        : "未配置"
    }`,
    `- 内容比例：${
      review.content_budget?.available
        ? `公共内容约 ${(review.content_budget.editorial_ratio * 100).toFixed(1)}%，品牌及产品约 ${(review.content_budget.brand_ratio * 100).toFixed(1)}%`
        : review.content_budget?.configured
          ? "已配置但无法计算"
          : "未配置"
    }`,
    ``,
  ].join("\n");
}

function replaceReview(workbench, reviewSection) {
  const pattern = /## 审核\s*[\s\S]*?(?=\n## (?:迭代日志|终稿确认|运营包装))/;
  if (!pattern.test(workbench)) throw new Error("工作台缺少 ## 审核 区块。");
  return workbench.replace(pattern, `${reviewSection.trimEnd()}\n`);
}

function resetOperations(workbench) {
  const pattern = /## 运营包装\s*[\s\S]*?(?=\n## 本轮沉淀)/;
  if (!pattern.test(workbench)) return workbench;
  return workbench.replace(
    pattern,
    [
      "## 运营包装",
      "",
      "- 短图文：",
      "- 视频号：",
      "- 小红书：",
      "- 公众号：",
      "- B站：",
      "- 抖音：",
      "",
    ].join("\n"),
  );
}

function archivePublishPackage(runDir, status, now) {
  const configured = status.publish_dir ? path.resolve(runDir, status.publish_dir) : path.join(runDir, "publish");
  const safeRoot = `${path.resolve(runDir)}${path.sep}`;
  if (!configured.startsWith(safeRoot) || !fs.existsSync(configured)) return "";

  const archiveRoot = path.join(runDir, "invalidated-publish");
  fs.mkdirSync(archiveRoot, { recursive: true });
  const stamp = now.replace(/[^0-9]/g, "").slice(0, 14);
  let archived = path.join(archiveRoot, stamp || "review");
  let suffix = 1;
  while (fs.existsSync(archived)) archived = path.join(archiveRoot, `${stamp || "review"}-${suffix++}`);
  fs.renameSync(configured, archived);
  writeJson(path.join(archived, "INVALIDATED.json"), {
    invalidated_at: now,
    reason: "强制重审已使旧发布包失效；只有重新审核通过并再次生成的 publish/ 才可使用。",
  });
  return path.relative(runDir, archived);
}

function updateOnePageStatus(markdown, destination, risk) {
  const stage = {
    ready_for_delivery: "审核通过，等待运营包装或人工交付检查",
    writer_revision: "审核未通过，等待主笔修改",
    visual_revision: "审核未通过，等待编导补画面设计",
    radar_followup: "审核未通过，等待情报雷达补采",
  }[destination];
  const nextAction = {
    ready_for_delivery: "可进入发布包装、记忆沉淀或人工终审。",
    writer_revision: "主笔根据审核必改项修改首稿。",
    visual_revision: "主创/编导模块补创意发散与决策、标志性场面、贯穿母题、证据发动机、情绪、声音、剪辑论证、动态版式和素材优先级。",
    radar_followup: "情报雷达补齐事实来源后重新锁主轴或改稿。",
  }[destination];
  return markdown
    .replace(/- 当前阶段：.*/, `- 当前阶段：${stage}`)
    .replace(/- 下一步：.*/, `- 下一步：${nextAction}`)
    .replace(/- 最大风险：.*/, `- 最大风险：${risk}`)
    .replace(/- 是否需要情报雷达：.*/, "- 是否需要情报雷达：已调用");
}

function reviewRun(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");
  if (status.publish_ready && !args.force) throw new Error("该任务已经进入发布状态；如需重审并使旧发布包失效，请加 --force。");
  if (
    (status.agent_profile || "legacy-pre-video") === "current" &&
    status.outline_gate_required &&
    (!status.outline_selected || status.outline_revisit_required)
  ) {
    throw new Error("方案大纲尚未选择或已因新反馈失效，不能审核。请先重选方案并重跑编导、主笔。");
  }

  const script = extractFinalScript(workbench);
  if (script.length < 80) throw new Error("工作台还没有完整首稿，不能审核。");
  const constraints = readJson(path.join(runDir, "constraints.json"), {});
  const constraintAudit = auditScriptConstraints(script, constraints);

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
  const visualSection = workbench.includes("\n## 画面设计") ? extractSection(workbench, "画面设计", "审核") : "";
  const review = scoreReview({
    script,
    editorSection,
    radarSection,
    visualSection,
    topic: status.topic || path.basename(runDir),
    task: {
      topic: status.topic || path.basename(runDir),
      type: status.type || "",
      mode: status.mode || "",
      platforms: status.platforms || "",
    },
    profile: status.agent_profile || "legacy-pre-video",
    writerSource: status.writer_source || "",
    constraintAudit,
    constraints,
  });
  // 盲比结果由 blind.mjs 写进 status.json；这里只带出来，不计分，也不改去向。
  const blindCompare = status.blind_compare || null;
  const blindStale = Boolean(blindCompare) && blindHash(script) !== blindCompare.script_hash;
  review.blind_line = formatBlindLine(blindCompare, { stale: blindStale });
  const destination = decideDestination(review, args.threshold);
  const reviewSection = formatReviewSection(review, destination);
  const updatedWorkbench = updateOnePageStatus(
    resetOperations(replaceReview(workbench, reviewSection)),
    destination,
    review.risks[0],
  );
  const now = new Date().toISOString();

  if (args.write) {
    const invalidatedPublishDir = args.force ? archivePublishPackage(runDir, status, now) : "";
    fs.writeFileSync(workbenchPath, updatedWorkbench);
    writeJson(statusPath, {
      ...status,
      current_stage: destination,
      next_action:
        destination === "ready_for_delivery"
          ? "可进入发布包装、记忆沉淀或人工终审。"
          : destination === "radar_followup"
            ? "情报雷达补齐事实来源后重新锁主轴或改稿。"
            : destination === "visual_revision"
              ? "主创/编导模块补创意发散与决策、标志性场面、贯穿母题、证据发动机、情绪、声音、剪辑论证、动态版式和素材优先级。"
              : "主笔根据审核必改项修改首稿。",
      review_score: review.score,
      review_destination: destination,
      review_spoken_chars: review.spoken_chars,
      locked_segments_checked: review.lock_audit?.checked || 0,
      locked_segments_passed: review.lock_audit?.ok ?? true,
      content_budget_checked: Boolean(review.content_budget?.configured),
      content_budget_passed: review.content_budget?.configured ? Boolean(review.content_budget?.available && !review.content_budget?.failed) : true,
      has_review: true,
      review_passed: destination === "ready_for_delivery",
      operations_ready: false,
      operations_platforms: "",
      publish_ready: false,
      publish_dir: "",
      publish_platforms: "",
      invalidated_publish_dir: invalidatedPublishDir || status.invalidated_publish_dir || "",
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write,
    score: review.score,
    passed: destination === "ready_for_delivery",
    destination,
    risk: review.risks[0],
    fix: review.fixes[0],
    risks: review.risks,
    fixes: review.fixes,
    notes: review.notes || [],
    style_fingerprint: review.style_fingerprint || null,
    blind_compare: blindCompare ? { ...blindCompare, stale: blindStale || Boolean(blindCompare.stale) } : null,
    spoken_chars: review.spoken_chars,
    lock_audit: review.lock_audit,
    content_budget: review.content_budget,
    review_section: reviewSection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已写入" : "预览"}审核：${result.passed ? "通过" : "不通过"}｜${result.score}`);
  console.log(`去向：${result.destination}`);
  console.log(`最大风险：${result.risk}`);
  console.log(`工作台：${result.workbench}`);
  console.log("");
  console.log(result.review_section);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = reviewRun(args);
  if (args.json) {
    const { review_section: reviewSection, ...summary } = result;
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
