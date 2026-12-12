#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/feedback.mjs [任务目录或 run_id] --radar <情报雷达JSON> [--radar <更多JSON>] [选项]

常用选项:
  --write          写入 workbench.md 和 status.json；不加时只预览
  --label 文本      本次反馈来源说明，默认使用 JSON 文件名
  --limit 数字      写入的代表评论数量，默认 8
  --json           输出 JSON 摘要

说明:
  把发布后评论、互动数据或平台反馈样本回流到单 Agentic 工作台，用于复盘、二次改稿和记忆沉淀。`;
}

function parseArgs(argv) {
  const args = {
    run: "",
    radars: [],
    label: "",
    limit: 8,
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
    else if (["--radar", "--label", "--limit"].includes(item)) {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
      if (item === "--limit") args.limit = Math.max(1, Number(value) || 8);
      else if (item === "--radar") args.radars.push(value);
      else args[item.slice(2)] = value;
    } else if (!args.run) {
      args.run = item;
    } else {
      throw new Error(`未知参数：${item}`);
    }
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

function cleanInline(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/g, "")
    .trim();
}

function normalizeSnapshot(data, filePath) {
  if (Array.isArray(data.sources)) return data;

  if (data.selected_note || Array.isArray(data.cards)) {
    const note = data.selected_note || {};
    const cards = data.cards || [];
    return {
      schema_version: "radar.v1",
      generated_at: data.collected_at || new Date().toISOString(),
      inputs: { files: [filePath], query: data.query || note.query || "" },
      summary: {},
      sources: [
        {
          platform: note.platform || "xiaohongshu_browser",
          url: note.url || data.search_url || "",
          retrieval_method: data.extraction_method || note.evidence?.extraction_method || "feedback_import",
          title: note.title || data.query || path.basename(filePath),
          author: note.author || "",
          publish_time: note.publish_time || "",
          body_status: note.body ? "已获取正文" : "未获取正文",
          comment_status: (note.comments || []).length ? "已获取评论" : "未获取评论",
          interaction_status: note.interactions ? "已获取互动" : cards.length ? "已发现搜索互动" : "未获取互动",
          citation_class: "B类仅参考",
          evidence: {
            excerpt: note.body || "",
            search_card_count: cards.length,
            extraction_method: data.extraction_method || note.evidence?.extraction_method || "",
          },
          comments: note.comments || [],
          interactions: {
            ...(note.interactions || {}),
            search_card_count: cards.length,
          },
        },
      ],
    };
  }

  throw new Error("无法识别的反馈 JSON。请传入情报雷达 radar.v1 结果，或支持的浏览器快照 JSON。");
}

function commentWeight(comment) {
  return (
    Number(comment.like_count || comment.upvote_count || comment.score || 0) +
    Number(comment.reply_count || 0) * 2 +
    Number(comment.share_count || 0) * 2
  );
}

function flattenComments(run) {
  return (run.sources || []).flatMap((source) =>
    (source.comments || []).map((comment) => ({
      ...comment,
      platform: source.platform || "unknown",
      source_title: source.title || source.url || "",
      source_url: source.url || "",
      weight: commentWeight(comment),
    })),
  );
}

function engagementScore(interactions = {}) {
  return (
    Number(interactions.like_count || 0) +
    Number(interactions.favorite_count || 0) * 1.2 +
    Number(interactions.comment_count || 0) * 2 +
    Number(interactions.share_count || 0) * 2 +
    Number(interactions.view_count || 0) * 0.01 +
    Number(interactions.danmaku_count || 0) * 0.8 +
    Number(interactions.coin_count || 0) * 1.5
  );
}

function classifyComment(comment) {
  const text = comment.text || "";
  if (/[?？]|怎么|为什么|能不能|是否|吗\b|该不该|多少/.test(text)) return "追问";
  if (/不懂|没明白|疑问|担心|风险|问题|质疑|真的假的|靠谱吗|击鼓传花|贵/.test(text)) return "质疑/困惑";
  if (/希望|想看|出一期|讲讲|求|能不能/.test(text)) return "内容需求";
  if (/同意|确实|真实|厉害|牛|赞|喜欢|先下手/.test(text)) return "认同";
  if (/如果|其实|感觉|认为|看起来|可能|应该|估值/.test(text)) return "补充观点";
  return "一般反馈";
}

function topFeedbackTypes(comments) {
  const buckets = new Map();
  for (const comment of comments) {
    const type = classifyComment(comment);
    if (!buckets.has(type)) buckets.set(type, []);
    buckets.get(type).push(comment);
  }
  return [...buckets.entries()]
    .map(([type, items]) => ({
      type,
      count: items.length,
      representative: [...items].sort((a, b) => b.weight - a.weight)[0]?.text || "",
    }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type, "zh-Hans-CN"));
}

function topSources(sources) {
  return [...sources]
    .map((source) => ({
      platform: source.platform || "unknown",
      title: source.title || source.url || "",
      url: source.url || "",
      score: Math.round(engagementScore(source.interactions || {})),
      comments: (source.comments || []).length,
    }))
    .sort((a, b) => b.score - a.score || b.comments - a.comments)
    .slice(0, 5);
}

function nextActions(types, comments) {
  const typeNames = new Set(types.map((item) => item.type));
  const actions = [];
  if (typeNames.has("追问")) actions.push("下一版开头先回答用户最直接的问题，减少铺垫。");
  if (typeNames.has("质疑/困惑")) actions.push("补一段事实边界或风险解释，把“哪些不能当事实”说清楚。");
  if (typeNames.has("内容需求")) actions.push("把内容需求整理成二条/跟进选题。");
  if (typeNames.has("补充观点")) actions.push("筛选高赞补充观点，交给主编判断是否升级主轴。");
  if (!comments.length) actions.push("当前没有评论样本，不能做反馈洞察；下一步应补平台评论或人工摘录。");
  if (!actions.length) actions.push("反馈较分散，先观察互动数据最高的平台，再决定是否二次改稿。");
  return actions;
}

function uniqueTexts(values) {
  return [...new Set(values.filter(Boolean))];
}

function loadFeedbackItem(radarInput) {
  const radarPath = path.resolve(process.cwd(), radarInput);
  const data = readJson(radarPath, null);
  if (!data) throw new Error(`无法读取反馈 JSON：${radarInput}`);

  const run = normalizeSnapshot(data, radarPath);
  const sources = run.sources || [];
  const comments = flattenComments(run).sort((a, b) => b.weight - a.weight);

  return {
    radar_path: radarPath,
    label: path.basename(radarPath),
    sources,
    comments,
    marker: `<!-- feedback-source: ${radarPath} -->`,
  };
}

function buildFeedback(args, existingWorkbench = "", { skipExisting = false } = {}) {
  if (!args.radars.length) throw new Error("feedback 需要至少一个 --radar <情报雷达JSON>。");

  const loaded = args.radars.map((radar) => loadFeedbackItem(radar));
  const skipped = loaded.filter((item) => existingWorkbench.includes(item.marker));
  const items = skipExisting ? loaded.filter((item) => !existingWorkbench.includes(item.marker)) : loaded;
  const sources = items.flatMap((item) => item.sources);
  const comments = items.flatMap((item) => item.comments).sort((a, b) => b.weight - a.weight);
  const types = topFeedbackTypes(comments);
  const label = args.label || (items.length === 1 ? items[0].label : `${items.length} 个反馈文件批量回流`);
  const sourceSummary = topSources(sources);
  const actions = nextActions(types, comments);
  const now = new Date().toISOString();
  const platforms = uniqueTexts(sources.map((source) => source.platform || "unknown"));
  const radarPaths = items.map((item) => item.radar_path);
  const markers = items.map((item) => item.marker);

  const subsection = [
    `### ${now}｜${label}`,
    ``,
    `- 来源文件：${radarPaths.length === 1 ? radarPaths[0] : `${radarPaths.length} 个文件`}`,
    `- 来源数：${sources.length}`,
    `- 评论/线索数：${comments.length}`,
    `- 涉及平台：${platforms.join("、") || "未记录"}`,
    `- 已获取互动来源：${sources.filter((source) => Object.keys(source.interactions || {}).length > 0).length}`,
    ...(radarPaths.length > 1 ? [``, `【来源文件】`, ...radarPaths.map((radarPath) => `- ${radarPath}`)] : []),
    ``,
    `【高互动来源】`,
    ...(sourceSummary.length
      ? sourceSummary.map((source) => `- [${source.platform}] ${source.title}｜互动分 ${source.score}｜评论 ${source.comments}${source.url ? `｜${source.url}` : ""}`)
      : [`- 未记录`]),
    ``,
    `【反馈类型】`,
    ...(types.length
      ? types.map((item) => `- ${item.type}：${item.count} 条｜代表：${cleanInline(item.representative) || "未记录"}`)
      : [`- 未记录`]),
    ``,
    `【高赞/高互动评论】`,
    ...(comments.length
      ? comments.slice(0, args.limit).map((comment) => {
          const author = comment.author || "匿名";
          const likes = Number(comment.like_count || comment.upvote_count || comment.score || 0);
          const replies = Number(comment.reply_count || 0);
          return `- [${comment.platform}] ${author}｜赞 ${likes}｜回复 ${replies}｜${cleanInline(comment.text)}`;
        })
      : [`- 未记录`]),
    ``,
    `【下一轮动作】`,
    ...actions.map((action) => `- ${action}`),
    ...markers,
    ``,
  ].join("\n");

  return {
    radar_paths: radarPaths,
    imported_items: items,
    skipped_items: skipped,
    label,
    sources,
    comments,
    types,
    actions,
    markers,
    subsection,
  };
}

function writeFeedback(args) {
  const runDir = resolveRun(args.run);
  const statusPath = path.join(runDir, "status.json");
  const status = readJson(statusPath);
  const workbenchPath = path.join(runDir, status.workbench || "workbench.md");
  const workbench = readText(workbenchPath);
  if (!workbench) throw new Error("找不到 workbench.md。");

  const previewFeedback = buildFeedback(args, workbench, { skipExisting: false });
  const feedback = buildFeedback(args, workbench, { skipExisting: args.write });
  const hasHeading = workbench.includes("\n## 发布反馈回流");
  const alreadyImported = feedback.imported_items.length === 0;
  let wroteBlock = false;

  if (args.write && !alreadyImported) {
    const block = hasHeading ? `\n\n${feedback.subsection}` : `\n\n## 发布反馈回流\n\n${feedback.subsection}`;
    fs.appendFileSync(workbenchPath, block);
    wroteBlock = true;
  }

  const now = new Date().toISOString();
  if (args.write) {
    const attemptedPaths = uniqueTexts([
      ...(status.feedback_files || []),
      status.feedback_file || "",
      ...feedback.radar_paths,
      ...feedback.skipped_items.map((item) => item.radar_path),
    ]);
    writeJson(statusPath, {
      ...status,
      current_stage: "feedback_imported",
      next_action: "根据发布反馈决定是否二次改稿、补情报或沉淀平台记忆。",
      feedback_imported: true,
      feedback_sources: Number(status.feedback_sources || 0) + feedback.sources.length,
      feedback_comments: Number(status.feedback_comments || 0) + feedback.comments.length,
      feedback_file: status.feedback_file || feedback.radar_paths[0] || attemptedPaths[0] || "",
      feedback_files: attemptedPaths,
      feedback_updated_at: now,
      updated_at: now,
    });
  }

  return {
    run_id: status.run_id || path.basename(runDir),
    run_dir: runDir,
    workbench: workbenchPath,
    wrote: args.write && wroteBlock,
    already_imported: alreadyImported,
    radar: feedback.radar_paths[0] || previewFeedback.radar_paths[0] || "",
    radars: previewFeedback.radar_paths,
    imported_radars: feedback.radar_paths,
    skipped_radars: feedback.skipped_items.map((item) => item.radar_path),
    label: (args.write ? feedback.label : previewFeedback.label),
    sources: feedback.sources.length,
    comments: feedback.comments.length,
    feedback_types: (args.write ? feedback.types : previewFeedback.types),
    next_actions: (args.write ? feedback.actions : previewFeedback.actions),
    preview: args.write ? undefined : previewFeedback.subsection,
  };
}

function printHuman(result) {
  console.log(`${result.wrote ? "已回流" : "预览回流"}：${result.run_id}`);
  console.log(`来源：${result.label}`);
  console.log(`来源数：${result.sources}；评论/线索：${result.comments}`);
  if (result.skipped_radars?.length) console.log(`已跳过重复文件：${result.skipped_radars.length}`);
  console.log(`工作台：${result.workbench}`);
  if (result.preview) {
    console.log("");
    console.log(result.preview.trim());
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const result = writeFeedback(args);
  if (args.json) {
    const { preview, ...summary } = result;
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
