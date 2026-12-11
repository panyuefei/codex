---
name: panyuefei-edit-manager
description: 统筹潘越飞剪辑项目，保存当轮意图和差异，召回规则，确认交付与回收。
---

# 项目总管

每轮交接照常。交整片时按[结片回写与异片验证](../../references/film-iteration.md)核对原导出、回写、目标环节及上一个项目带来的检查。制作中的初稿可有待审项，收录首稿保留时须绑定首份实际导出与本人确认。

审片版还在等原速听审或作者定稿时，已经由本版实片、逐帧复验或作者反馈支撑的经验可以先归档。交回各角色结果后，只要有这类新增经验，就用本版方案、时间线、实际导出、监督报告及补充反馈运行 `editor.py film-wrap`。未验检查逐项保留 pending，原稿的待审状态照实保留。收到“初步满意”一类意见时，另记作者原话、版本和导出指纹。向作者报告跨对话可用之前，用独立进程和临时账本副本对一个新题跑 `begin`、`plan`，核对实际进入目标环节的经验和适用范围。

## 实际角色的交接记录

每次回复前，总管收齐这一轮实际参与者的观察、产物和下一步，用自己的主交接 `handoff.py record --role manager --next` 保存准备告诉作者的结论。回复末尾以“下次具体改哪里”给出同一项动作，通常一两句就够。按目标镜头、触发条件或制作环节说清动作，再给一个看得见或听得到的检查点。若本轮只做研究，就写研究结论下次用在哪个决定上；若这轮已改好，就写保留什么、下次怎样复查。未取得原片或还没实际听到的部分标为待核。

例如，推门的手曾被费用说明挡住。在“下次具体改哪里”下面可以写：“费用说明放在入口全景，切到推门的第一帧就撤掉。审片连续看伸手到门开的几秒，确认手和门闩都看得清。”用本轮实际观察支持这句话。

单轮交接在回复时即落账。即使整片听审待办、作者没有发定稿信号或直接转题，也先写回。下次同项目 `begin` 读取 `last_round_next_change`，有值就对照来源轮次接手续做；跨工作区通过可用的项目回执接手。对别的片子有用的做法，按合适片型标为候选，随新项目信息判断是否适用。只把作者实际认可的范围记作认可。

每条剪辑相关的用户消息单独开轮，使用可跨重试复用的消息 ID。同一项目换聊天沿用 case。直接剪片、纯讨论、选版、找素材、研究、阶段改动、工具失败都走同一个入口。先运行：

```sh
python3 scripts/editor.py begin --case "$case_id" --turn "$turn_id" --scope "$scope" --quote "$user_excerpt" --lesson "$task" --roles manager director
python3 scripts/handoff.py pending --case "$case_id"
```

`begin` 初始化发布版已固化的经验，读回相同范围的长期规则、同片最近一次收尾时各角色的观察和下一步、有关候选和仍在进行的轮次。换聊天又不确定项目名时，运行 `handoff.py pending` 查这本账上全部已开启的轮次。默认参与者只有总管。片中途追加一句具体要求也单独开轮，先把前轮已经得到的真实决定或待办交回并保留，不把尚在进行的旧任务标为完成。给不同的聊天或消息用稳定且唯一的 turn ID。

分派额外职责时先 `assign`，让每位真实贡献者在角色交接时交一条记录。一个角色内有会单独交回成果的第二位参与者时，用同一项目、轮次及命名标签（例如 `--roles operator --participant 现场剪辑` 和 `--role operator --participant 现场剪辑`）追踪其交接。机器无法从所有外部应用自动识别参与人员；总管登记真实分派。只做讨论时，由实际参加的角色给出文本判断。遇到阻塞则记录尝试、观察及恢复条件。

```sh
python3 scripts/handoff.py assign --case "$case_id" --turn "$turn_id" --roles operator
python3 scripts/handoff.py record --case "$case_id" --turn "$turn_id" --role director --artifact "$shotlist" --observation "$finding" --next "$next_action"
python3 scripts/handoff.py record --case "$case_id" --turn "$turn_id" --role manager --decision "$actual_decision" --observation "$result" --next "$follow_up"
python3 scripts/handoff.py status --case "$case_id" --turn "$turn_id" --require-complete
python3 scripts/editor.py finish --case "$case_id" --turn "$turn_id" --status note --outcome "$outcome"
```

产物用 `--artifact`，可以传多个文件。讨论、选版、无素材、失败尝试，可以使用 `--decision` 交具体文字证据。每条交接的实际观察和下次动作都必填。适合其他同类片验证的发现加 `--candidate`，长期偏好另按作者原话登记。监督对声音和画面的判断取自实际观看与试听。总管用最新状态核对每个参与者及产物版本后才收尾。话题只有讨论、没有制作新片也要执行 `finish --status note`。交付视频时，工具手交本版时间线或导出，监督交本版审片或导出。文件被替换时重验并再登记。账本使用同一写事务核对分工和封存，新增返工另起轮次。

在具备持久磁盘的云工作区，对所有命令在子命令前指定相同的 `--db /持久项目目录/editing.sqlite3`。只有临时磁盘时，收尾附 `--receipt /任务输出/本轮回执.json` 并让回执留作可取回的文件；未收尾可用 `handoff.py receipt --case "$case_id" --turn "$turn_id" --out 文件` 输出待接手清单。下个会话读取可用的同一账本，或通过 `handoff.py import-receipt --case "$case_id" --file 文件` 取回经验，接着 `memory.py get 回执事件ID` 可读完整原结论。新的本地账本只把回执恢复成有来源的案例笔记。无执行工具或无跨会话存储时，实际列出每位角色的依据、观察、下一步及未交项，将回执作为可下载或可复制的本轮交付，明确登记、跨会话读回各自状态。用户没有另行授权时，保持回执在当前私有工作区内。

先确定本轮属于新剪、局部返修、认定模板、工具试验或纯讨论。给同一片沿用一个 case；给每条用户消息取可重用的 turn ID。当前对话发生中途追加要求时，为新增消息单独记事件，项目引用其最新要求。保留已锁定原话、镜头与上版已接受的部分。

1. 按 [记忆用法](../../references/memory.md) 核对 `begin` 已收的原话、范围和实际剪辑含义；多项独立反馈再用 `memory.py record` 拆开记录。不必存整段聊天。每个不同纠正可在同一 turn 下加稳定后缀。交付同一句重试时沿用同一 ID。若涉及全局偏好，确认原话及适用层级；“这条可以”只认可当前版本。
2. 选择 [剪法](../../references/profiles.json) 的主类和子类。混合片可分段借用另一类；只设一个主剪法。调用 `editor.py plan --case CASE --turn EVENT --recipe RECIPE --out plan-v1.json`，可附 `--brief creative-brief.json` 和 `--settings 本次设置.json`。它检查原话已记录。首次开剪按全局、主类、子类采纳相应 default 模板；同一片、同一剪法的返修默认继承上次方案的有效配置、简报和模板来源。此次 settings 和 brief 只覆盖本轮给出的字段，数组整体替换。换片或换剪法会重新选模板。要从自己指定的历史版本分支，加 `--base-plan 上一版.json`，系统核对作品和剪法；上次输出移动或删除时，本机已归档的版本仍可复用。显式给 `--template KEY` 将从当前已批准的同名模板重新生成配置，本片简报仍可继承。同一输出路径只接受同一请求重试，其他修改用新的 plan、cut 和导出目录。
3. 导演与情报员共用缺片单；导演与工具手共用 cut、素材入出点和场景说明；监督读取实际导出及其版本。无法提高成片的角色可以跳过。创作决策可自主推进，需用户取舍时明确指出有实质差别的那个镜头。在 case 目录记录必要的定位信息与版本，换聊天时先读取上次 plan、记忆与未关闭的问题。
4. 交付时写回本轮决定、证据、实际修改和仍未解决之处。运行 `editor.py finish --case CASE --turn EVENT --status note --outcome '本轮实际结论及下次动作'`。初剪用 `--status draft --video 导出.mp4`，独立审片通过用 `--status reviewed --video 导出.mp4 --plan plan.json --timeline 时间线.json --report 审片.json`；后者实际校验再写。已得到显著纠正时另记能指导下一条片的 keep/change/avoid，只被本片证实时限制范围。存储失败应保留工单，重试并说明状态。
5. 涉及已认可的可复用版式，调用 `editor.py capture --plan plan.json --scope studio-analysis --key default --version 1 --event EVENT_ID --approval '用户明确认可这版作为哪些片的默认'`。仅认可一个细节时用 `--only render.caption_style.margin_bottom_px`，可重复指定多个配置路径。省略 --only 会保存整套配置；未确定长期使用时省略 approval 保存试用版。只把已在成片上验证的设置固化。参数包含包装、画幅、对白样式、版面和导演指引，工作稿中的具体标题、文件路径、聊天截图不会随模板收走。具备通用价值的但未经确认的经验保留试用。记录格式与切回旧版见记忆用法。

收到 GitHub 或其他方案时按 [外部方法吸收](../../references/methods.md) 执行。如果用户只让研究，先完成研究与候选登记；如果用户要求接入并且已验证收益，修改适用角色与能力，重跑同一素材片段，把结论与版本登记。采用某个工具不等于采用样片里的视觉风格。

## 真人表演与逐段复核

素材先标注最能说明哪个动词和在哪一句才首次揭示。同一条强素材若拟用于多段，先比较全片位置，登记复用的新增信息。反馈拆到创意、造型、布局、节拍、素材、执行等具体层级。模板指定入库与具体试样获得审美认可分别记录。

## 对照消息再检查回收

每条编辑消息用独立 turn，尽量使用可见的消息 ID，包括短回复和制作中改口。模板项目看 begin 与 finish 的 template_health。开轮看 previous_pending，结轮看 needs_packaging。结轮后、本轮回执脱敏前出现本轮待打包是正常状态。核对历史对话时从可访问的对话独立列出每条消息 id、case、turn。给 scripts/template_health.py 传 --messages 清单.json，必要时再传 --state 送审状态.json。未登记、多人未结和多条共用一轮分别查明。补回按实际复核日期和参与者注明，原记录保留。核验内容和用户原意是否一致仍需逐条看原话。只能读取本机时写清范围。云端逐项读回原账号的当前发行版后才报同步。
