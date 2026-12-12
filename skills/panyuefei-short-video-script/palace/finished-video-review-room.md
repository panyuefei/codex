# Finished Video Review Room

## 适用任务

- 用户提供已经发布、客户确认或制作完成的视频，要求分析创意、画面、情绪、美学、剪辑或反哺 Agent。
- 需要比较“脚本写了什么”和“成片最后实际做了什么”。

## 必读顺序

1. `context/voice.md`（情绪温度）
2. `references/finished-video-fingerprint.md`
3. `references/creative-director.md`
4. `references/visual-director.md`
5. `memory/creative-ledger.md` 与 `memory/visual-memory.md`
6. 对应终稿脚本、项目 brief 和历史改稿记录
7. 成片本身
8. `memory/style-memory.md` 与 `memory/workflow-memory.md`

## 运行路线

1. 确认成片身份：题目、版本、是否发布、是否客户确认，不把拍摄原素材当终片。
2. 读取技术信息：时长、比例、分辨率、音视频轨道；按固定间隔抽帧并建立画面索引。
3. 分析十层：主创命题、标志性场面、贯穿母题、人物/物件/空间、证据发动机、情绪、表演、美术、声音、剪辑论证。
4. 找到对应终稿，区分脚本原有设计、拍摄现场新增、剪辑二次创作和客户模板要求。
5. 横向比较至少 3 条成片，提取稳定规律；单条特殊处理只进入案例库。
6. 把结果拆成“应保留、应优化、剪辑反馈、稳定规则候选、项目特例、规则置信度”。
7. 使用 `visual-feedback.mjs` 写入同一工作台的 `成片反馈回流`，再由 `memory.mjs sync` 更新视觉记忆。
8. 生成 Agent 更新建议，按层归位：写法先在核心样本上数一遍，成立的进 `references/style-constitution.md`；画面规律进 `references/visual-director.md` 和视觉记忆；创意决策进主创参考和创意账本；流程问题进路线卡或流程记忆。`context/voice.md` 只在身份、受众或思考方式变了时才动。
9. 更新后做一次回归检查：终稿的括号画面备注只写可拍的镜头，不能被成片的逐帧拆解污染；客户专属视觉不能被误学成通用规则。

## 默认产出

- 每条成片的核心创意和情绪路径。
- 共同视觉指纹与差异模型。
- 脚本到成片之间发生了什么变化。
- 哪个场面真正成为记忆点，创意是否贯穿中段和结尾。
- 静音、只听声音、单帧和手机可读四项测试结果。
- 可直接写回 Agent 的规则，以及明确不应固化的项目特例。

## 工具边界

- 可使用 `scripts/analyze_finished_video.swift` 生成逐秒分析和 5 秒画面索引。
- 使用 `node content-agentic/bin/visual-feedback.mjs <run_id> --video <成片> ... --write` 回流人工复盘；单条成片默认置信度为“单条成片验证”。
- 自动文字识别只用于定位，不能替代准确逐字稿；口播内容优先读取已确认终稿或正式字幕。
- 抽帧只用于结构分析，关键情绪、转场和声音判断仍需回看对应片段。
