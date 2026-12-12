export function isOrganizationCommentary(text) {
  const corpus = String(text || "");
  const organizationDomain =
    /组织|管理|KPI|考核|愿景|共识|团队稳定|人才|层级|汇报线|自主探索|研究文化|扁平|负责人|责任真空/.test(corpus);
  const mechanismSignal =
    /组织实验|管理实验|管理成本|探索时间|机会成本|聚焦|取舍|自驱|流程|制度|结果.{0,6}负责|组织图/.test(corpus);
  return organizationDomain && mechanismSignal;
}

export function isFinancialMarketCommentary(text) {
  const corpus = String(text || "");
  const directMarketSignal =
    /IPO|首次公开募股|股票|股价|市值|估值|发行价|交易所|买入|卖出|涨停|跌停|收益率|基金|债券|募资|投资建议|二级市场|公开市场/.test(corpus);
  const priceMarketSignal =
    /价格|涨|跌|收益|回报/.test(corpus) &&
    /股票|股价|估值|市值|发行|交易|投资者|散户|基金|指数/.test(corpus);
  return directMarketSignal || priceMarketSignal;
}

export function isTechProductCritique(text) {
  const corpus = String(text || "");
  const explicitProductCritique =
    /产品错位|产品表达|能力边界|恐怖谷|拟人|外观|量产|稳定交付|ROI|回本|展示性|生产性|接近发布会/.test(corpus);
  if (isOrganizationCommentary(corpus) && !explicitProductCritique) return false;

  const techDomain =
    /机器人|人形|AI硬件|AI 眼镜|AI眼镜|智能汽车|自动驾驶|超级\s*App|AI影视|消费科技|产品发布|发布会|拟人|商业化|量产|ROI|回本|交付/.test(corpus);
  const critiqueSignal =
    /科技产业批评|产业批评|批评|吐槽|恐怖谷|不像人|像不像|太着急|不安|警惕|不喜欢|不对劲|产品错位|展示性|生产性|接近发布会|不是震撼|不是兴奋/.test(corpus);
  return techDomain && critiqueSignal;
}
