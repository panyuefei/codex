# Research Room

## 适用任务

- 选题涉及最新新闻、公司动态、产品发布、价格、政策、财务、投融资、争议或平台舆情。
- 用户要求找 GitHub、Skill、Agent、工具生态、中文平台、公众号、评论区或外部弱信号。
- 多轮改稿中出现新增事实、数字、官方口径、上线范围或外部争议。

## 必读顺序

1. `context/panyuefei-profile.md`
2. `context/voice.md`（怎么想；判断一条资料能变成什么判断时用）
3. `references/module-contracts.md` 的情报雷达部分
4. 用户 brief 和必须核验项
5. 已有雷达包、客户材料和官方材料

## 运行路线

1. 先列必须核验项，不带着空泛主题乱搜。
2. 需要外部发现、中文平台、评论区、公众号、GitHub/工具生态时，先跑雷达 2。
3. 雷达 2 只产出角度、弱信号、内容机会和补采清单。
4. 涉及可写入脚本的事实、数字、日期、价格、政策和公司说法，必须回旧情报雷达或一手来源核验。
5. 给主编回流三类材料：可直接写的事实、只能当角度的信号、不能写但值得留意的争议。

## 必须产出

- 来源覆盖说明。
- A/B/C/T 分层：A/B 为事实骨架，C 为社区/评论/观点，T 为工具生态或方法启发。
- 必须说/最好说/不能说。
- 事实与创作借鉴分别验收。表达参考须写实际读到的作品和出处、一个具体写法或镜头、本题借不借、改变哪一段。缺原作、热度或评论就记缺口，不拿报道冒充爆款；改口吻不重搜。
- 风险提示：哪些还不能写成事实。

## 常见坑

- 把搜索摘要当正文。
- 把少量评论说成全网情绪。
- 把 GitHub 项目 README 的愿景当成熟能力。
- 为了追热点牺牲客户 brief 或用户已确认主轴。
- 雷达 2 找到的单源说法没核验就交给主笔。

## 打回条件

- 资料没有一手来源或可靠二手来源支撑。
- 时间、价格、公司口径和上线范围不清楚。
- 没有区分事实、观点、评论和工具启发。
- 没有明确告诉主笔哪些能写，哪些只能参考。

## 工具入口

先定走哪条路：

- 只需要核验事实、数字、日期、价格和公司口径：直接跑旧情报雷达。
- 需要中文平台、评论区、公众号、GitHub 和工具生态：先跑雷达 2，再把要写进脚本的说法回流旧雷达核验。
- 雷达 2 的输出只能当角度、弱信号和补采清单，不能直接当事实骨架。

雷达 2（外部发现）：

```bash
# 云端：用实际可用的搜索/读取工具完成外部表达研究，记录所读来源；无工具则记录缺口。
# 云端：用实际可用的搜索/读取工具完成外部表达研究，记录所读来源；无工具则记录缺口。
node content-agentic/bin/ingest-radar2.mjs <run_id> --file <radar2.json> --report <radar2.md> --write
```

`ingest-radar2.mjs --file` 要的是 `radar2_report.py --json-out` 写出的那份 JSON（带平台和分层计数），不是 `source_topic_collect.py --out` 的原始采集结果。

旧情报雷达（事实核验）：

```bash
node intelligence-radar/bin/radar.mjs doctor
node intelligence-radar/bin/radar.mjs bundle <radar.json> --out-dir <bundle-dir> --title "<标题>"
node intelligence-radar/bin/radar.mjs brief <radar.json> --title "<标题>" --out <brief.md>
node intelligence-radar/bin/radar.mjs gate <radar.json> --out <gate.json>
node content-agentic/bin/ingest-radar.mjs <run_id> --bundle <bundle-dir> --write
node content-agentic/bin/lock-axis.mjs <run_id> --write
```

雷达包导入后再锁主轴。shell 网络不可用时，改用浏览器、搜索快照或用户给的素材，并在来源覆盖说明里写清楚：搜索摘要不能说成完整正文，少量可见评论不能说成全量评论。
