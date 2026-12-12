import fs from "node:fs";
import path from "node:path";

const routeLabels = {
  action: "A 行动实证型",
  human: "B 人物纪录型",
  concept: "C 观念场面型",
};

const scoreKeys = [
  ["topicSpecificity", 25],
  ["wordPictureUnity", 25],
  ["emotionTruth", 15],
  ["evidenceStrength", 15],
  ["attentionMemory", 10],
  ["feasibility", 10],
];

const requiredStyle = ["stance", "hook", "emotionArc", "humorSource", "valueLanding", "driftRisk"];
const requiredConstitution = [
  "audienceFeeling",
  "coreConflict",
  "pictureContribution",
  "signatureScene",
  "recurringMotif",
  "motifOrigin",
  "lastImage",
  "evidenceEngine",
  "rejectedCliches",
];
const requiredDirection = [
  "directorModel",
  "visualProposition",
  "visualAxis",
  "emotionTone",
  "firstShot",
  "evidenceChain",
  "syncStrategy",
  "writingConstraint",
  "visualGrammar",
  "artWorld",
  "performanceDirection",
  "layoutStrategy",
  "editRhythm",
  "editingArgument",
  "realReaction",
  "screenReadability",
  "soundDirection",
  "soundMotif",
  "endingHold",
  "visualPayoff",
  "midsectionPayoff",
  "bracketPolicy",
  "coreMethod",
];
const requiredOriginality = ["routeDifference", "transplantTest", "surfaceDedup", "templateCollision", "conclusion"];
const genericAnchors = new Set([
  "ai",
  "人工智能",
  "科技",
  "未来",
  "商业",
  "效率",
  "产品",
  "用户",
  "公司",
  "行业",
  "数据",
  "体验",
]);

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function requireText(object, field, prefix, errors) {
  if (!clean(object?.[field])) errors.push(`${prefix}.${field} 不能为空`);
}

function ngrams(value) {
  const normalized = clean(value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
  const grams = new Set();
  for (let index = 0; index < normalized.length - 1; index += 1) grams.add(normalized.slice(index, index + 2));
  return grams;
}

function similarity(left, right) {
  const a = ngrams(left);
  const b = ngrams(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function routeText(route) {
  return [route.concept, route.signature, route.emotion, route.evidence, route.sound, route.feasibility].map(clean).join(" ");
}

function scoreRoute(route, errors) {
  let total = 0;
  for (const [key, max] of scoreKeys) {
    const value = Number(route.scores?.[key]);
    if (!Number.isFinite(value) || value < 0 || value > max) {
      errors.push(`routes.${route.id}.scores.${key} 需要 0-${max} 的数字`);
      continue;
    }
    total += value;
  }
  return total;
}

function anchorHits(anchors, text) {
  const normalized = clean(text).toLowerCase();
  return anchors.filter((anchor) => normalized.includes(clean(anchor).toLowerCase()));
}

export function loadCreativeBrief(input, cwd = process.cwd()) {
  if (!input) return null;
  const filePath = path.isAbsolute(input) ? input : path.resolve(cwd, input);
  if (!fs.existsSync(filePath)) throw new Error(`找不到创意简报：${filePath}`);
  let brief;
  try {
    brief = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`创意简报不是有效 JSON：${error.message}`);
  }
  return { brief, filePath };
}

export function validateCreativeBrief(brief, expectedTopic = "") {
  const errors = [];
  if (brief?.schemaVersion !== "panyuefei.creative-brief.v2") {
    errors.push("schemaVersion 必须是 panyuefei.creative-brief.v2");
  }
  if (!clean(brief?.topic)) errors.push("topic 不能为空");
  if (expectedTopic && clean(brief?.topic) && !clean(expectedTopic).includes(clean(brief.topic)) && !clean(brief.topic).includes(clean(expectedTopic))) {
    errors.push(`创意简报 topic 与任务不一致：${brief.topic}`);
  }

  const anchors = Array.isArray(brief?.topicAnchors) ? brief.topicAnchors.map(clean).filter(Boolean) : [];
  const single = brief?.mode === "scene-led";
  const minAnchors = single ? 1 : 3;
  if (single) {
    for (const field of ["source", "availability", "reveal", "fallback"]) requireText(brief.scene, field, "scene", errors);
  }
  if (anchors.length < minAnchors) errors.push(`topicAnchors 至少需要 ${minAnchors} 个本题专属锚点`);
  for (const anchor of anchors) {
    if (anchor.length < 2 || genericAnchors.has(anchor.toLowerCase())) errors.push(`topicAnchors 含泛词或过短锚点：${anchor}`);
  }

  for (const field of requiredStyle) requireText(brief?.style, field, "style", errors);
  for (const field of requiredConstitution) requireText(brief?.constitution, field, "constitution", errors);
  for (const field of requiredDirection) requireText(brief?.direction, field, "direction", errors);
  for (const field of requiredOriginality) requireText(brief?.originality, field, "originality", errors);

  const routes = Array.isArray(brief?.routes) ? brief.routes : [];
  const ids = routes.map((route) => route.id);
  if (single ? !(routes.length === 1 && Object.hasOwn(routeLabels, ids[0])) :
      routes.length !== 3 || !["action", "human", "concept"].every((id) => ids.includes(id))) {
    errors.push(single ? "强场面路线只需一个有效路线" : "routes 必须恰好包含 action、human、concept 三路");
  }
  const scoredRoutes = routes.map((route) => {
    for (const field of ["concept", "signature", "emotion", "evidence", "sound", "feasibility"]) {
      requireText(route, field, `routes.${route.id || "unknown"}`, errors);
    }
    return { ...route, score: scoreRoute(route, errors), label: routeLabels[route.id] || route.id };
  });

  for (let left = 0; left < scoredRoutes.length; left += 1) {
    for (let right = left + 1; right < scoredRoutes.length; right += 1) {
      const overlap = similarity(routeText(scoredRoutes[left]), routeText(scoredRoutes[right]));
      if (overlap > 0.68) {
        errors.push(`三路创意表层过于相似：${scoredRoutes[left].id}/${scoredRoutes[right].id} 相似度 ${overlap.toFixed(2)}`);
      }
    }
  }

  const selectedRoute = clean(brief?.decision?.selectedRoute);
  if (!ids.includes(selectedRoute)) errors.push("decision.selectedRoute 必须是三路之一");
  for (const field of single ? ["reason", "recentDedup"] : ["reason", "auxiliaryRoute", "notSelected", "recentDedup"]) {
    requireText(brief?.decision, field, "decision", errors);
  }
  const maxScore = Math.max(...scoredRoutes.map((route) => route.score), -1);
  const selected = scoredRoutes.find((route) => route.id === selectedRoute);
  if (selected && selected.score !== maxScore) {
    errors.push(`主路线不是独立评分最高路线：${selectedRoute}=${selected.score}，最高=${maxScore}`);
  }

  const criticalText = [
    brief?.constitution?.signatureScene,
    brief?.constitution?.recurringMotif,
    brief?.constitution?.motifOrigin,
    brief?.constitution?.lastImage,
    brief?.direction?.firstShot,
    ...scoredRoutes.map(routeText),
  ].join(" ");
  const hits = anchorHits(anchors, criticalText);
  if (new Set(hits).size < minAnchors) errors.push(`核心创意没有实际使用至少 ${minAnchors} 个本题锚点`);
  if (!anchorHits(anchors, brief?.constitution?.motifOrigin).length) errors.push("母题来源没有连接本题锚点");
  if (!anchorHits(anchors, brief?.originality?.transplantTest).length) errors.push("移植测试没有指出本题不可替换锚点");
  if (!/不(?:能|可|成立|适用)|必须重做|无法原样/.test(clean(brief?.originality?.transplantTest))) {
    errors.push("移植测试必须明确说明为什么不能原样移植到别题");
  }
  if (!/通过/.test(clean(brief?.originality?.conclusion))) errors.push("原创性审计结论必须明确写“通过”");

  const genericProps = criticalText.match(/工单|筹码|账本|卡片|暂停键|印章|档案盒|透明盒/g) || [];
  if (genericProps.length && !anchorHits(anchors, brief?.constitution?.motifOrigin).length) {
    errors.push("使用通用道具时必须说明它从哪个本题事实长出来");
  }

  return {
    ok: errors.length === 0,
    errors,
    anchors,
    anchorHits: [...new Set(hits)],
    routes: scoredRoutes,
    selectedRoute,
  };
}

export function applyCreativeBrief(context, brief, validation) {
  const selected = validation.routes.find((route) => route.id === validation.selectedRoute);
  const auxiliary = validation.routes.find((route) => route.id === brief.decision.auxiliaryRoute);
  const direction = brief.direction;
  const constitution = brief.constitution;
  return {
    ...context,
    scene: brief.mode === "scene-led" ? brief.scene : null,
    creativeSource: "authored-brief",
    topicAnchors: validation.anchors,
    styleExecution: brief.style,
    originality: brief.originality,
    motifOrigin: constitution.motifOrigin,
    directorModel: direction.directorModel,
    directorModelLabel: direction.directorModelLabel || direction.directorModel,
    selectedCreativeRoute: validation.selectedRoute,
    creativeRoutes: validation.routes,
    creativeDecision: {
      selectedRouteLabel: selected?.label || validation.selectedRoute,
      reason: brief.decision.reason,
      auxiliaryRouteLabel: auxiliary?.label || brief.decision.auxiliaryRoute,
      notSelected: brief.decision.notSelected,
      dedup: brief.decision.recentDedup,
    },
    audienceFeeling: constitution.audienceFeeling,
    coreConflict: constitution.coreConflict,
    pictureContribution: constitution.pictureContribution,
    signatureScene: constitution.signatureScene,
    recurringMotif: constitution.recurringMotif,
    lastImage: constitution.lastImage,
    evidenceEngine: constitution.evidenceEngine,
    rejectedCliches: constitution.rejectedCliches,
    visualProposition: direction.visualProposition,
    visualAxis: direction.visualAxis,
    emotionTone: direction.emotionTone,
    emotionArc: brief.style.emotionArc,
    firstShot: direction.firstShot,
    evidenceChain: direction.evidenceChain,
    syncStrategy: direction.syncStrategy,
    writingConstraint: direction.writingConstraint,
    visualGrammar: direction.visualGrammar,
    artWorld: direction.artWorld,
    performanceDirection: direction.performanceDirection,
    layoutStrategy: direction.layoutStrategy,
    editRhythm: direction.editRhythm,
    editingArgument: direction.editingArgument,
    realReaction: direction.realReaction,
    screenReadability: direction.screenReadability,
    soundDirection: direction.soundDirection,
    soundMotif: direction.soundMotif,
    endingHold: direction.endingHold,
    visualPayoff: direction.visualPayoff,
    midsectionPayoff: direction.midsectionPayoff,
    bracketPolicy: direction.bracketPolicy,
    coreMethod: direction.coreMethod,
  };
}
