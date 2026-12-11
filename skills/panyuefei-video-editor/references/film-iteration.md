# 整片监督、结片回写与下片验证

## 从实际导出开始

新剪辑方案会携带 `review_protocol=full-export-v1`。从技能目录执行下例。已有历史方案加 `--audit` 即可回测。传 `--audit-dir` 决定联系表和在原片复看的位置；缺省在时间线旁的「审片证据」写入。需要可解码输入、本地 FFmpeg 和 ffprobe。工具缺失或素材不可读时，监督注明未核原因。

```sh
python3 scripts/review.py --plan plan.json --timeline timeline.json --video edit.mp4 --audit-dir audit
```

程序读取全片显示帧和时间戳，按每半秒选一帧输出整屏联系表。对突现又消退的暗带或黑画面，以及实际时间线给出的切点和可见图层出入点，另出带帧号的连续帧页。固定栏目内窗从本期工程读取。第一、末帧附近的暗场也可在报告里找到。监督在小屏大小复查实际导出，留意无意露出的系统 UI、字幕挤占字段、跨镜残留或高光压掉主体。暗色衣服、立柱或刻意的黑场都可能触发提示，需结合连续帧识别。

音乐核查按时间线中的曲目、节目位置、源入点、增益变化与实际导出的混合音轨做信号比对。结果列出匹配、疑似偏弱和未判窗口。遇到关键段未判时回听该段。把匹配、真实原速听感、作者认可分别登记。

监督在本版本的原报告增加 `export_review`。以 `视觉或声音通道/疑点ID` 绑定巡检输出，逐项记下 `confirmed`（确认缺陷）、`intentional`（有意的设计或现场动作）或 `cleared`（查看原片后排除），并用 `evidence` 写具体观察。如下仅示意字段，实际填写以本次播放与巡检结果为准。

```json
{
  "export_review": {
    "full_speed_watched": true,
    "program_listened": true,
    "observation": "填写全片原速观看的设备或显示大小、实际听过的关键区间与观察。",
    "overview_evidence": "填写从全片联系表复查的具体画面和时码。",
    "boundary_evidence": "填写从连续边界帧复查的具体图层或切点和时码。",
    "findings": {
      "visual/实际疑点ID": {"status": "confirmed", "evidence": "填写缺陷的实际时码、可见内容和责任环节。"}
    }
  }
}
```

确认的缺陷写进原有的 `issues` 并派回。收到新导出后重新运行并绑定该文件，再把处置与证据填回新报告。全片原速观看、节目声试听、疑点处置或来源未能完成时保留待核。按原有流程用 `review.py --report report.json --require-pass` 和 `editor.py finish` 结案。

## 每条片收一次整片账

`finish --status reviewed` 将本片各轮决定、实片问题、下一片应执行的动作汇总，成功后返回 `film_wrap`。已交付的历史项目，或本人稍后补充反馈，可单独用 `film-wrap`。它要求报告绑定同一份方案、时间线和导出。补记时保留本次实际核到的范围。仅有过程意见、没有交片，继续用逐轮回执。

```sh
python3 scripts/editor.py film-wrap --plan plan.json --timeline timeline.json --video edit.mp4 --report report.json --film-feedback feedback.json --out wrap.json
```

每项新经验用稳定的 `rule_id` 和 `version`。标明适用场景 `when`、下次怎么做 `action`、适用范围 `scope` 及实际执行环节 `stage`（素材、导演、剪辑、图形、混音、监督）。技术错误可关联报告已复验的问题 `issue_id`；正例可关联报告已通过的 `check`；审美方向要能回到本人的原话与轮次。只对本片有效的事项标 `category=project`、`scope=case`。未归类、未验的事在回写里列出。每条经验只写足够让下次能采取行动的内容。

将补充材料写在 `feedback.json`，顶层为 `case`、`video_sha256`、`lessons`、`checks`。也可以直接在绑定的监督报告的 `film_learning` 下写这两组。已修复问题里可用 `learning` 给出新规则；新片原有规则也可由 `rule_id`、`rule_version` 和 `first_found_by` 回填。规则版本有行为变化时递增版本号。

## 下一条片验证什么

新片按原入口 `editor.py begin`、`editor.py plan` 启动。计划的 `film_learning.checks` 给出其他项目中符合本片型、剪法或通用范围的候选。总管按它标出的环节分工。结片时引用本次方案实际携带的规则编号和版本。

| 实际发生了什么 | 写法和依据 |
| --- | --- |
| 新片执行了这项检查 | `checked`。在监督报告对应检查写 `status=pass`、`rule_ids`、`timecode` 和可观察的证据，结片反馈的 `check` 与时码需匹配。 |
| 监督先发现并修好了同类问题 | `caught_and_fixed`。绑定同一规则、同一份导出的已复验问题，带 `first_found_by=reviewer` 和修复证据。 |
| 本人先指出了同类问题 | `author_found_again`。以问题编号、用户轮次及本人原话核对。 |
| 首稿的关键设计得到本人保留 | `first_cut_kept`。绑定首次交付成片的 SHA-256 和本项目实际的本人选版原话。 |
| 这条片未用该做法、或没验到 | 分别写 `not_applicable`、`pending` 和理由。未回复、没有返工和没有撞上检测器都不自动记成功。 |

用 `editor.py film-show --case 项目名` 回看某条片的结片记录。用 `editor.py film-stats` 查各条规则在哪些项目执行过，哪些问题复发、由监督主动修复，哪些设计得到本人首稿认可。同一项目重试只计一次。通用候选在适用的新片上继续试用。正式美术模板沿用本人选版流程。比较首稿质量从后续陌生选题开始统计。

本机不同聊天可使用同一剪辑账本。换一台机器时，用 `film-export --rule 规则ID@版本 --out candidates.json` 导出具体候选，核对其中通用的文字后，用 `film-import --file candidates.json` 在另一账本恢复待验证的候选。该清单只含选中的规则与匿名来源指纹。原片、项目全文、次片成绩及作者投票留在原账本。云端新会话能直接读插件随附的已发布候选。
