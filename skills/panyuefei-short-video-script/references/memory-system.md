# 记忆系统

记忆只记录能改变以后表现的东西，不记录过程废话。

## 记忆文件

- `context/panyuefei-profile.md`：长期稳定画像、默认受众、表达底线、禁用倾向和已验证结构。
- `context/voice.md`：怎么想。身份底盘、受众关系、情绪温度、思维基因五条、亲历证据和客户商单语气；不存句式和样本。
- `references/style-constitution.md`：怎么写。读核心样本的导读和量出来的基线。
- `corpus/core/`：风格的唯一标准。20 篇核心样本原文、`fingerprint.json` 基线和单篇拆解 `notes-*.md`。样本由老潘圈定，增删后跑 `node content-agentic/bin/fingerprint.mjs --rebuild`。
- `references/genre-structures.md`：题材骨架、开头入口、标题和商业账本的历史归纳，只在核心样本覆盖少的题材上参考。
- `palace/*.md`：任务路线卡，记录不同任务该怎么读文件、调用模块、产出和打回。
- `memory/style-memory.md`：表达风格、常用结构、禁用表达。
- `memory/creative-ledger.md`：近期创意路线、标志性场面、贯穿母题、声音母题、已饱和套路和近作去重。
- `memory/visual-memory.md`：导演模型、可视命题、证据链、情绪曲线、动态版式、剪辑节拍及成片验证规则。
- `memory/platform-memory.md`：不同平台标题、封面、文案、评论反馈。
- `memory/client-memory.md`：客户偏好、禁忌、审批风险。
- `memory/case-library.md`：成功案例、失败案例、可复用主轴。
- `memory/workflow-memory.md`：流程偏好、默认模式、重流程触发条件。

## 什么时候写入

- 用户确认一条长期稳定的表达偏好或禁忌时，写入 `context/panyuefei-profile.md`。
- 用户确认一条可复用的写法（开头、句式、节奏、结尾、禁用表达）时，先在 `corpus/core/` 的核心样本上数一遍：成立的写进 `references/style-constitution.md`，只在单题成立的记进 `memory/style-memory.md`，题材骨架进 `references/genre-structures.md`。身份、受众关系、情绪温度或思考方式变了，才更新 `context/voice.md`。来源必须是终稿、稳定反馈或用户明确要求，不能是一次性中间草稿。
- Agent 反复出现流程偏差时，更新 `palace/` 对应路线卡；例如没读核心样本、编导后置、改稿推翻保留项、客户反馈优先级混乱或发布包串题。
- 用户明确说“这个好”“这个不对”“以后别这样”。
- 一次任务最终定稿。
- 多轮客户/服务商/品牌/用户本人反馈中，出现被反复确认的保留项、禁用项、结构偏好或客户审批规则。
- 发布后有平台反馈。
- 已发布/已完成成片与终稿之间出现可复用的导演、拍摄、剪辑或美术规律。
- 审核发现反复出现的问题。
- 情报雷达发现稳定的新平台策略。
- Agent 自动模块出现可复现偏差：主笔通用化、格式不符合短视频终稿标准、编导后置化、事实边界不稳、运营包装模板串味、发布包串题或旧案例词残留。

## 首稿和定稿成对学习

每条任务只存"AI 首稿 + 老潘定稿"一对，中间稿不进库。定稿必须来自 `workbench.mjs finalize` 确认过的终稿；历史对子直接指定 `--final` 文件。

- 存一对：`node content-agentic/bin/pair.mjs save <run> --draft <AI 稿文件> --final <定稿文件> --editor 老潘|客户|混合|不明 --direction AI稿被改|AI改动被退回`。AI 稿是 `draft.mjs --write` 时冻结的 `first-draft.md`（`--force` 覆盖不动它）；定稿是 `finalize` 时存的 `final.md`。
- 对比只出材料和记数：哪些句子留下了、哪些被删了、哪些是新写的、指纹怎么变。差异归类和升格由主控读完材料后判断。
- 一类差异要在 2 对样本里出现才提示可升格，只数老潘本人改的文风类差异；客户改的、混合的只当旁证。升格前先在 20 篇核心样本上数一遍，数出来的结果填在升格记录里。
- 台账在 `corpus/pairs/ledger.json`，`pair.mjs note` 记候选差异，`pair.mjs ledger` 看状态。已升格、已退役的候选不删，留记录。

## 反馈通道

| 反馈类型 | 典型来源 | 处理方式 | 写入位置 |
| --- | --- | --- | --- |
| 内容/改稿反馈 | 用户本人、服务商、品牌、客户 | 用 `workbench.mjs note` 拆成保留项、修改项、新增事实、是否回雷达和 brief 更新；按问题回主编、主笔、编导、审核或情报雷达 | 终稿后同步到 `style-memory.md`、`client-memory.md`、`case-library.md` |
| 成片主创/视觉反馈 | 已发布/客户确认成片、终稿、剪辑复盘 | 用 `visual-feedback.mjs` 拆成主创路线、标志性场面、贯穿母题、声音、视觉兑现、平台数据、应保留/优化、项目特例和置信度 | `creative-ledger.md`、`visual-memory.md`、`case-library.md`，必要时更新主创/编导参考和工具 |
| 发布/平台反馈 | 评论区、高赞问题、收藏转发、平台标题和封面反馈 | 先用情报雷达或平台样本归一成 JSON，再用 `feedback.mjs` 写回工作台 | `platform-memory.md`、`case-library.md` |
| Agent 功能反馈 | 当前 Agent 或工具自动输出不达标 | 不只人工修稿；必须判断是内容质量、格式、事实边界、模板串味还是工具缺口，并写回规则、评分或脚本逻辑 | `workflow-memory.md`、`references/module-contracts.md`、对应 `bin/*.mjs` |

## 成熟度检查

一个反馈系统算成熟，至少满足：

- 每一轮修改知道来源、保留项、修改项和新增事实。
- 新增事实、数字、价格、政策、公司动态和外部争议会自动触发回雷达；纯语气、节奏、画面、标题和结构反馈不滥用雷达。
- 最终学习对象是终稿和真实反馈路径，不是中间草稿。
- 发布后反馈能进入平台记忆和案例库。
- 成片反馈能进入创意账本和视觉记忆，并区分脚本推演、单条成片验证、跨成片稳定和平台数据验证。
- Agent 自己出错会留下改进记录，并落实到评分、模块契约或自动化工具，而不是下次继续靠人工救。
- 发布包装经过主题族校验，非 IPO/财经交易选题不得出现无关的投资、涨跌、接盘、承担未来价格等旧模板词。
- 风格规则不是口号集合：每条都要能在核心样本里指出原句和篇数，说不出出处的不写进风格宪法。
- 路线卡不是知识库，必须只保存任务读取顺序、运行路线、产出要求、常见坑和打回条件。

## 写入格式

```text
## YYYY-MM-DD｜主题

- 触发：用户反馈或任务结果。
- 规则：以后遇到类似情况怎么做。
- 证据：对应稿件、平台或案例。
- 适用范围：全局/某客户/某平台/某类选题。
```

## 不写入

- 一次性的中间想法。
- 未验证的猜测。
- 用户没有确认的风格偏好。
- 已经过期的平台规则。
- 只适用于单一项目的客户信息不要写入画像卡，写入 `client-memory.md` 或案例库。

## 复用方式

开始任务前先看相关记忆：

- 稳定基线先看 `context/panyuefei-profile.md`。
- 写稿前先看 `references/style-constitution.md` 和 2 篇同嗓音同形态的核心样本，再看 `context/voice.md`（怎么想）和 `style-memory.md`。
- 主创前置先看 `creative-ledger.md` 做近作去重，再看 `visual-memory.md`、成片指纹、主创参考和编导参考。
- 跑流程前看 `palace/index.md` 并选择对应路线卡。
- 分平台前看 `platform-memory.md`。
- 客户商单前看 `client-memory.md`。
- 选题卡住时看 `case-library.md`。
- 判断流程复杂度前看 `workflow-memory.md`。

## 工具化同步

任务工作台通过审核后，优先运行：

```bash
node content-agentic/bin/memory.mjs sync <run_id> --write
```

如果是 Agent 功能反馈，不一定等终稿确认；可先直接写入 `memory/workflow-memory.md`，并同步更新评分规则、模块契约或对应工具。人工修好的结果要反向变成规则。

如果任务经历了多轮修改，先记录每轮反馈：

```bash
node content-agentic/bin/workbench.mjs note <run_id> --source "客户/服务商/品牌/自我" --feedback "原始反馈" --keep "必须保留" --change "必须修改" --new-info "新增事实或口径" --write
```

如果终稿已经稳定，先确认终稿，再同步记忆：

```bash
node content-agentic/bin/workbench.mjs finalize <run_id> --source "客户确认/用户确认/已发布" --reason "几天内不再修改，作为最终发布稿" --write
node content-agentic/bin/memory.mjs sync <run_id> --write
```

如果已经有成片，先把成片复盘回流，再重新同步视觉记忆：

```bash
node content-agentic/bin/visual-feedback.mjs <run_id> --video <成片> --route <主创路线> --model <导演模型> --signature <标志性场面> --motif <贯穿母题> --sound <声音反馈> --payoff <视觉兑现> --metrics <平台数据> --keep <应保留> --improve <应优化> --editing <剪辑反馈> --rule <稳定规则候选> --confidence 单条成片验证 --write
node content-agentic/bin/memory.mjs sync <run_id> --write
```

该命令会从 `workbench.md` 提取：

- 主轴。
- 审核结果。
- 运营包装。
- 本轮沉淀。
- 情报边界。
- 多轮改稿日志。
- 终稿确认状态。
- 主创/编导成片蓝图和成片反馈回流。

然后写入：

- `memory/style-memory.md`
- `memory/creative-ledger.md`
- `memory/visual-memory.md`
- `memory/platform-memory.md`
- `memory/case-library.md`

同步时会写入 `memory-source` 标记，避免同一个 run 重复沉淀。
