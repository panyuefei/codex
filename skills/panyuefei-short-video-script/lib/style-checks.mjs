// 文风检查公共模块（2026-11 抽出）
// 这些规则同时被 bin/review.mjs 和 tests/ 使用。放在这里，避免审核逻辑和测试脚本各写一份、
// 改完主程序后测试仍然全绿却已经失效。

export function stripVisualNotes(text) {
  return String(text || "")
    .replace(/（[^）]*）/g, "")
    .replace(/\s+/g, "");
}

export function sentenceLengths(script) {
  return stripVisualNotes(script)
    .split(/[。！？!?；;\n]+/)
    .map((item) => item.replace(/[，,：:“”"'（）()\s]/g, "").length)
    .filter((length) => length > 0);
}

export function hasMechanicalFragmentation(script) {
  const lengths = sentenceLengths(script);
  if (lengths.length < 24) return false;
  const short = lengths.filter((length) => length <= 15).length;
  const veryShort = lengths.filter((length) => length <= 7).length;
  return short / lengths.length > 0.78 && veryShort / lengths.length > 0.42;
}

// 开头清晰度自检：第一段是否包含“谁+做了什么”，禁止纯悬念
export function checkOpeningClarity(script) {
  const opening = String(script || "").replace(/^#[^\n]*\n/, "").trim().slice(0, 260);
  if (!opening) return { ok: false, reason: "开头为空" };
  // 产品名常写成小写（ai、qclaw），不能只认大写开头。
  const hasEntity = /[A-Za-z][A-Za-z0-9]{1,}|[\u4e00-\u9fa5]{2,}(?:公司|集团|发布会|模型|芯片|宣言|协议|订单|平台)/.test(opening);
  // 现场原声开头（“孩子：‘这是奥特曼，你都认错了。’”）本身就是有人在说话、在做事。
  const hasQuote = /[“"「][^”"」\n]{2,}[”"」]/.test(opening);
  const hasAction = hasQuote || /做|发布|开源|签|宣布|推出|花|写|拉|完成|上线|收购|融资|联手|合作|试|用|打开|点|问|发|建|改|关|拨|飞|登机|买|看|去|拍|搓|跑|说|拿|戴|装|赚|亏|减|达到|离开/.test(opening);
  // 第一人称 + 具体时间地点也构成清晰开头。真实稿常从“我在机场干了件事”开始，
  // 不能因为没有公司名就被判成纯悬念。
  const hasPerson = /我|我们|他|她|你|团队|同事/.test(opening);
  // 老潘的开头常是“去年的时候，我的体重达到了 93 公斤”这种：我 + 一个时间或一个数字。
  const hasScene = /机场|高铁|车站|公司|办公室|手机|会议|群|片场|出差|登机|路上|家里|早上|晚上|昨天|今天|那天|去年|今年|前年|上周|这周|上个月|这个月|前两天|这几天|最近|刚|\d/.test(opening);
  const isPureSuspense = /[?？]\s*$/.test(opening) && !hasEntity && !hasQuote && !(hasPerson && hasScene);
  if (isPureSuspense) return { ok: false, reason: "纯悬念开头：第一段读完不知道在讲什么事、什么公司、什么人" };
  if (!hasEntity && !hasQuote && !(hasPerson && hasScene)) return { ok: false, reason: "第一段缺少具体实体（公司/产品/人物/事件）" };
  if (!hasAction) return { ok: false, reason: "第一段缺少具体动作（谁做了什么）" };
  return { ok: true, reason: "" };
}

// 段落抽检（启发式）：中段段落是否有具体事实、现场动作或新增解释，避免只有情绪和空判断
export function checkParagraphLayers(script) {
  const blocks = String(script || "")
    .split(/\n{2,}/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith("#") && !/^（[^）]*）$/.test(item) && item.replace(/（[^）]*）/g, "").length > 45);
  if (blocks.length < 4) return { ok: true, thin: [], ratio: 0 };
  const middle = blocks.slice(1, -1);
  const thin = [];
  for (const block of middle) {
    const text = block.replace(/（[^）]*）/g, "");
    // 事实可以是数字，也可以是原话、屏幕元素或一个具体动作。对话和现场段落不该被判成薄段落。
    const hasFact = /\d|亿|万|%|美元|元|参数|许可证|协议|订单|合同|财报|营收/.test(text);
    // 中文数字（两条、三遍、四个地方）在口播里极常见，但“一个普遍问题”“这一轮”也会误命中。
    // 改用具体对象判断：段落里只要提到真实存在的东西，就不是空洞议论。
    // 原词表只有办公场景。老潘的定稿一半在家里和路上：孩子、老婆、床、秤、眼镜，还有带英文名的产品。
    const hasConcreteObject = /客户|群|会议|脚本|版本|待办|排期|素材|文档|听记|手机|电脑|片子|项目|需求|口径|负责人|截止|交付|报价|合同|录音|日历|行程|航班|机场|会议室|屏幕|消息|链接|表格|文件|孩子|儿子|女儿|老婆|房东|财务|师傅|博主|床|秤|眼镜|戒指|耳机|键盘|动画|游戏|护照|账号|粉丝|[A-Za-z]{3,}/.test(text);
    // “我把……”“我又用……”“我唯一半途插嘴的”：第一人称的具体动作就是现场，不是空议论。“我们需要重新理解”不算。
    const hasSelfAction = /我(?!们)[^，。！？!?\n]{0,6}(?:把|让|用|给|做|试|看|买|问|说|花|拿|带|去|跑|拍|搓|装|睡|改|发|写|找|拉|插嘴|占)/.test(text);
    const hasLiveAction = /["“「][^"”」]{2,}["”」]|打开|点开|发到|问了|问的|拉进|拍下|扫了|翻出|给他看|推给|录了一遍|创建|设定|找了|找那|改了|改的|定了|定的|换了|换了|回了|回的|开了|开的|过了|看了|催|挪|删|躺在|标出|标记/.test(text);
    const hasContrast = /而|但|却|过去|以前|三年前|现在|今天|曾经|从.{0,12}到|vs|不再|变成/.test(text);
    const hasExplanation = /意味着|说明|本质|也就是说|换句话说|这背后|位置变了|裁判变了|逻辑变了|真正/.test(text);
    if (!hasFact && !hasConcreteObject && !hasLiveAction && !hasSelfAction) {
      thin.push(text.slice(0, 30) + "...");
    } else if (!hasFact && hasLiveAction && !hasContrast && !hasExplanation) {
      // 纯动作段落是允许的，不判薄
      continue;
    }
  }
  const ratio = middle.length ? thin.length / middle.length : 0;
  return { ok: ratio <= 0.5, thin, ratio };
}

// 翻译层检查（2026-11 修订）：翻译是认知转折，不是每段必需的桥接口号。
// 判定改为双向：全篇 1-3 处为佳；超过一半段落都带引导词，反而提示模板化风险。
export function checkTranslationLayer(script) {
  const blocks = String(script || "")
    .split(/\n{2,}/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith("#") && !/^（[^）]*）$/.test(item) && item.replace(/（[^）]*）/g, "").length > 45);

  if (blocks.length < 3) return { ok: true, missing: [], ratio: 0, count: 0 };

  const middle = blocks.slice(1, -1);

  const translationPhrases = [
    "说白了", "翻译过来", "本质上", "也就是说", "也就是", "真正的问题", "真正的问题是",
    "表面", "其实", "也就是说", "换句话说", "这意味着", "这说明",
  ];

  let count = 0;
  for (const block of middle) {
    if (translationPhrases.some((phrase) => block.includes(phrase))) count += 1;
  }

  const ratio = middle.length ? count / middle.length : 0;
  const overTemplated = ratio > 0.6 && middle.length >= 3;

  return {
    ok: !overTemplated,
    missing: [],
    ratio,
    count,
    overTemplated,
    suggestion: overTemplated
      ? `有 ${count}/${middle.length} 个段落都用了翻译层引导词，读起来像模板。保留最关键的 1-3 处，其余改回具体场景、对话或动作。`
      : "",
  };
}

// 亲历证据检查（2026-11 修订）：数量不设配额，家人朋友不再单独算分。
// 只看有没有一个能被拍摄验证的真实动作或现场。
export function checkPersonalAnchor(script) {
  const text = String(script || "");
  const anchors = [];

  if (/我试|我用|我打开|我点|我拉|我让|我带|我花|我做|我去|我到|我开|我发|我塞|我关|我拨|我录|我拍|我问|我翻|我改|我建|我设|我扒|我刚从/.test(text)) {
    anchors.push("亲自操作");
  }
  if (/我看到|我注意到|我发现|我观察到|我翻到|我问他|我跟他说/.test(text)) {
    anchors.push("在场观察");
  }
  if (/我儿子|我闺女|我女儿|我老婆|我老公|我爸|我妈/.test(text) && /作业|打卡|上学|家里|饭桌|车里/.test(text)) {
    anchors.push("家人现场");
  }
  if (/我朋友|一个朋友|我同事/.test(text) && /微信|电话|饭|群里|跟我说/.test(text)) {
    anchors.push("他人现场");
  }

  const ok = anchors.length >= 1;
  return {
    ok,
    anchors,
    count: anchors.length,
    suggestion: ok
      ? ""
      : "缺少可拍可核的亲历现场。要么补一个真实操作或现场，要么把这段改成明确标注的推断，不要写'我试了'。",
  };
}

export function hasProcessLanguage(script) {
  return /这版稿子按这个方向写|我会分三层讲|情报雷达里的评论样本|情报雷达提醒我们|平台材料可以参考|最后的判断是：|当前最稳的底稿是/.test(script);
}

// 实测稿元语言检查（2026-11 新增）：测试方法、失败预案、核来源纪律属于制作备注，
// 写进观众口播就会把片子变成测试方案。只检测出现在正文的这类自述。
export function hasTestMethodNarration(script) {
  const patterns = [
    /我要(?:做|来做个|做一个)(?:一次)?(?:压力)?测试/,
    /(?:这|本次|这次)(?:是|算)(?:一次|个)?(?:压力)?测试/,
    /(?:我)?(?:不会|不能|不去)预写(?:它的)?(?:回答|答案)/,
    /(?:如果)?(?:它)?(?:答错|失败|答不上来)(?:了)?(?:也|也要)(?:保留|照实|留下来)/,
    /(?:实测|测完)(?:之后|以后)(?:再|才)(?:锁稿|定稿)/,
    /(?:答案|结论)(?:要|得)?(?:回去|回头)?核(?:一下)?来源/,
    /(?:这|本)(?:条|支)片(?:子)?(?:的)?(?:验收标准|成功标准)/,
  ];
  return patterns.some((re) => re.test(script));
}
