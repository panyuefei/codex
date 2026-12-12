// 独占一行的画面备注：（……）、【……】、[……]、(……)。
const visualNotePattern = /^(?:（[\s\S]*）|【[^】]*】|\[[^\]]*\]|\([^)]*\))[。.，,；;]?$/;
const commercialSignalPattern =
  /(?:下载|点击|预约|专区|直播|回看|4K|高清|免费|无延迟|无广告|会员|版权|球迷圈|球迷卡|平台|产品|功能|App|应用|服务|社区|入口|领取|购买|下单|小红书|抖音|快手|视频号|淘宝|天猫|京东|百度|腾讯|联想|华为|小米)/i;
const realScenePattern =
  /(?:我(?:来到|站在|走到|坐在|穿过|拍下|继续过|逛|看见|试过|上手|体验)|现场|展会|展馆|展台|排队|试玩|玩家|比赛|互动|拍照|球场|闸机|安检|看台|座位|草皮|球衣|围巾|身边|脚下|终场|陌生人|人群|手感|跟手|眼睛|耳朵)/;

// 回到人：第一人称的动作或反应、别人的一句原话、身边具体的人。
// 老潘圈定的核心商单定稿里，产品是“我这件事”的工具：卖点讲两三句就回到我、老婆、房东、财务。
// 原来只认展会和球场的现场词（闸机、看台、展台），按空行分段，不留空行的定稿会被量成上千字的广告段。
const personReturnPattern =
  /我(?!们)|[“"「][^”"」\n]{2,}[”"」]|老婆|孩子|儿子|女儿|我爸|我妈|房东|财务|同事|朋友|团队|主编|老板|负责人/;

function escapeRegExp(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasCommercialCallToAction(script) {
  const directActionPattern =
    /(?:点击.{0,8}下载|(?:^|[，。！？!?；;\s])(?:快|现在|赶紧|欢迎)?来.{0,10}(?:看|体验|使用)|预约|领取|购买|下单)/gim;
  const benefitActionPattern =
    /(?:(?:免费|无广告).{0,10}(?:看|观看|直播|回看|体验|使用|下载|领取|试用)|(?:看|观看|直播|回看|体验|使用|下载|领取|试用).{0,10}(?:免费|无广告))/gi;
  const negationBeforePattern =
    /(?:不|别|勿|禁止|无需|无须|不用|不是|并非|没有|并没有).{0,5}$/;

  const hasAffirmativeMatch = (pattern) => {
    for (const match of script.matchAll(pattern)) {
      const prefix = script.slice(Math.max(0, match.index - 10), match.index);
      if (!negationBeforePattern.test(prefix)) return true;
    }
    return false;
  };

  return (
    hasAffirmativeMatch(directActionPattern) ||
    hasAffirmativeMatch(benefitActionPattern)
  );
}

export function measureUngroundedCommercialBlock(script, options = {}) {
  const brandTerms = Array.isArray(options.brandTerms) ? options.brandTerms.filter(Boolean) : [];
  const taskEntityPattern = brandTerms.length
    ? new RegExp(brandTerms.map(escapeRegExp).join("|"), "i")
    : null;
  // 按行量，不按空行分段：定稿多数一行一个气口、不留空行。
  const paragraphs = String(script || "")
    .split(/\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph && !visualNotePattern.test(paragraph));

  let commercialStarted = false;
  let currentChars = 0;
  let maxChars = 0;

  for (const paragraph of paragraphs) {
    const hasCommercialSignal =
      commercialSignalPattern.test(paragraph) || Boolean(taskEntityPattern?.test(paragraph));
    const returnsToRealScene = realScenePattern.test(paragraph) || personReturnPattern.test(paragraph);

    if (!commercialStarted && hasCommercialSignal) commercialStarted = true;
    if (!commercialStarted) continue;

    if (returnsToRealScene) {
      maxChars = Math.max(maxChars, currentChars);
      currentChars = 0;
      continue;
    }

    if (hasCommercialSignal || currentChars > 0) currentChars += [...paragraph].length;
  }

  return Math.max(maxChars, currentChars);
}

export function findCommercialClaimRisks(script) {
  const checks = [
    { label: "竞品贬损/行业指控", pattern: /伪千帧|虚标(?:乱象|参数|性能|帧率)?|假参数|山寨|智商税|割韭菜|劣质屏/ },
    { label: "绝对效果承诺", pattern: /零反光|完全不反光|绝对不反光|秒杀所有竞品|碾压所有竞品|吊打所有竞品/ },
    { label: "未经证明的唯一性", pattern: /只有(?:我们|它|这台).{0,10}(?:是真|能做到)|行业唯一|真正千帧/ },
  ];
  return checks.filter((check) => check.pattern.test(String(script || ""))).map((check) => check.label);
}
