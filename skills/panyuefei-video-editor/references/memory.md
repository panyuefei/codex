# 剪辑记忆的写入与调用

每次接手剪辑、改片、模板设计或工具试验，先用项目固定短名和剪法范围召回上次结论。每一轮结束前记录本轮新增的指令、修改与观察，保留来源、片子和适用条件。把“这条片节奏不错，但 00:23 太挤”拆成两条可独立撤销的记录。纯进度讨论也可记一次 `observe`，经验写“本轮仅核对进度，尚无画面偏好反馈”。只摘与剪辑有关的必要短句，不归档完整谈话和原素材。

以下从本技能目录执行。正式记忆保存在 macOS 的 `~/Library/Application Support/PanyuefeiVideoEditor/memory.sqlite3`，跨聊天、项目和技能更新保留。演练时在脚本名后、子命令前加 `--db /临时目录/test.sqlite3`。查询空库返回空集合。每次写入以实际返回的事件编号为准。

```sh
python3 scripts/memory.py recall --case 存储大会 --scope studio --scope studio-analysis
python3 scripts/memory.py record change.json
python3 scripts/memory.py get storage-r2-subtitle-01
python3 scripts/memory.py history --case 存储大会
```

这个示例为棚内行业解读。生产时取路由实际输出的主类型和剪法 ID。通用范围写 `global`。同名模板的具体剪法优先于主类型，主类型优先于通用。本条片的明确指令优先于各层公共经验。工具试验从 `methods` 读取，模板从 `templates` 读取；`trial_*` 只作为待测线索，`rejected_methods` 用于避免重复踩坑。

## 每轮反馈

`record` 接受一个 JSON 文件，也可用 `-` 从标准输入读。一个事件对应一个决定，`event_id` 使用稳定的“项目-修改轮次-对象”标识。同样内容复用同一 ID 可安全重试；内容变化用新 ID。可选 `timecode` 请写明片名版本和时码属于源片还是成片。音画一时未核实可以直接写明。

```json
{
  "type": "feedback", "event_id": "storage-r2-subtitle-01",
  "case": "存储大会", "scope": "studio-analysis", "kind": "change",
  "quote": "这里先让我把数字看完", "lesson": "报告数字出现后，在本段原声读完单位再切人像。",
  "timecode": "v2 成片 00:23 左右", "level": "case"
}
```

`kind` 有保留 `keep`、修改 `change`、避免 `avoid`、观察 `observe`。用户自己说了什么放 `quote`，剪辑师推断放 `lesson`；没有偏好时如实写出当轮任务原话。默认 `level=case`，只跟随同一片子。经复核且值得其他片参考的单片经验可另标 `transfer=candidate`，其他相符剪法下通过 `related_lessons` 召回，不进入作者偏好。用户明确将反馈推广到某类作品，另存一条 `level=standing`，`confirmation` 填支持该范围的确认原话，并准确填写 `scope`。反复出现的项目经验可以提交给用户考虑固化。多次看到同一种剪法本身无法证明用户已确认它。

当旧经验被新反馈修订，在新反馈加 `"supersedes": "旧事件ID"`；范围与层级必须一致，单片经验还须属于同片。用户要撤销时，写 `{"type":"revoke","event_id":"storage-r3-undo","case":"存储大会","scope":"studio-analysis","target":"storage-r2-subtitle-01","reason":"这次反馈只针对另一处画面，撤回此项"}`。历史始终保留。撤销新反馈不会复活它曾替代的旧意见。目标规则换了适用范围时，分别撤销旧范围、记录新范围。

## 保存模板、批准、切回旧版本

```json
{
  "type":"template","event_id":"studio-caption-v1-trial","case":"存储大会",
  "scope":"studio-analysis","key":"report-caption","version":1,"status":"trial",
  "settings":{"render":{"caption_style":{"font":"PingFang SC","size_px":62,"margin_bottom_px":180,"outline_px":3}}}
}
```

模板参数按主控约定放入 `packaging`、`render`、`frame_design` 或 `directions`。`caption_style` 位于 `render` 内。未经接线的设计属性在分镜和验收中处理。试用样片稳定且用户认可后，把同一版同一组参数用新 `event_id`、`status=approved` 和 `confirmation` 写入。只有明确认可的具体模板才能启用。下次在 `recall.templates[].settings` 拿到生效参数。改参数须增版本号；新版本处于试验状态时仍沿用上次批准版。要回到某个批准版本，写入以下事件，或用 `get` 加批准事件 ID 只读查看旧版。

```json
{"type":"activate_template","event_id":"studio-caption-rollback-r4","case":"下一条行业片","scope":"studio-analysis","target":"studio-caption-v1-approved","reason":"用户希望该类片恢复第一版字幕布局"}
```

若某个批准有误，可撤销其批准事件，账本会重放未撤销的选择，恢复此前符合条件的版本。模板一经创建，同一版本的参数不可改写。读 `history` 能看到试验、批准、启用和撤回全过程。

## 从 GitHub 或其他项目吸收方法

以具体功能和明确版本为单位，登记原始链接、发布号或提交、适用场景、已有做法。新方法先记试验。只有能指到同片段、同条件的前后结果或实际限制，才录入采纳或不采纳。记录实现条件和商用限制；需要上网、上传、启动生成或安装依赖的动作按该次请求处理。被采纳的是这项能力，作者自带的字号、节奏和模板仍需经本人风格校准。

```json
{
  "type":"method","event_id":"trial-cue-v1","case":"行业片字幕实验","scope":"global",
  "key":"cut-caption-alignment","url":"https://github.com/example/example",
  "revision":"示例版本标记","application":"跳剪后复核首尾字",
  "before":"旧做法沿用原录音的字幕时刻。","status":"trial"
}
```

完成比较后，以同 `key/scope/revision` 和新事件 ID 填 `status=adopted` 或 `rejected`、`after`（试验结果）和 `evidence`（样片版本、时码、对照材料或已核实限制）。新修订版试验失败会保留此前被采纳的其他修订。查看单条事件的 `active_record` 只表示它尚未撤销或被明确取代；当前用于生产的规则、模板、方法以 `recall` 的相应集合为准。
