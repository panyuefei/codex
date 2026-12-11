# 从外拍原件挑出值得连看的动作

先回答本句需要看见什么。把回看过的原片片段或单帧写进简报，写明实际看到的动作，保留同一事件前后的观察点。脚本将分散记录按源秒排序，找出符合本期叙述的动作顺序，列出值得原速连看的段落。它不会自行认人、看懂画面或更改剪点。

## 一份可以直接试的简报

下例是虚构的输入格式，时间均为原片秒。将内容存成 brief.json，运行 `python3 scripts/field_candidates.py brief.json`。新外拍方案中直接查看 `field_candidates`。

```json
{
  "field_beats": [
    {"id":"close","kind":"ending","intent":"最后一句由谁收住","subject":"受访者甲","steps":["指向","收手"],"scene_subject":"车间","scene_steps":["机器停下"],"keywords":["停机"]}
  ],
  "field_candidates": [
    {"id":"a","source":"cam/roll.mov","duration":28,"event":"现场一","subject":"受访者甲","origin":"original","at":10.4,"visible":"甲手指指向传送带","tags":["指向"]},
    {"id":"b","source":"cam/roll.mov","duration":28,"event":"现场一","subject":"受访者甲","origin":"original","at":13.1,"visible":"甲收回手，转向镜头","tags":["收手"]},
    {"id":"c","source":"cam/wide.mov","duration":15,"event":"车间全景","subject":"车间","origin":"original","in":8,"out":10,"visible":"传送带停住，工人离开","tags":["机器停下"]},
    {"id":"d","source":"cam/roll.mov","duration":28,"in":9,"out":10,"transcript":"停机后呢？"}
  ]
}
```

- `field_beats` 中每段填写唯一 id、kind 和 intent。按本期原话选 opening 开场、action 观察或操作、reaction 反应、history 历史变化、ending 收尾。用 subject 和有先后顺序的 steps 写出要看见的变化，keywords 用来搜转写和画面文字记录。可限定 source、event、已核实的 speaker。仅有原话时先给关键词找线索。
- `field_candidates` 中一条观察一个唯一 id。source 指向原件，切片先换回原件时间。单帧填 at，已看片段填 in 和 out。duration 填原件完整视频时长。缺时长时不会猜后界，另查片尾。可用 evidence 记录原件回看图或核验出处。主体、机位、重拍次数和同一场里的不同事件要分清，尤其不要把另一人的手或另一次回答接上来。
- 只有已看到的肯定动作才写进 tags，词语与 steps 逐项相等。脚本只在同一 source、event、subject、origin 内按顺序组合。人物反应要核对当时谁看到了什么。不同人的反打另立候选，原速确认是否同一问答。仅一张照片无法推出一段镜头。留景案可用一个已连看且有入出点的区间。
- 实拍用 original，示意或重现用 illustration，史料用 archive。后两种只参与开场、历史演绎候选。让历史变化可见，例如先看双方同框、再看位置替换。另核史实及素材用途。末句用 scene_subject 和 scene_steps 单列留景案，与留人案对照。
- 归档现场转写可用 `python3 scripts/field_candidates.py brief.json --onsite mcp-onsite-candidates.json` 本地读取。将 `clipto_rows(payload)` 的返回数组加到简报即可供后续方案使用。转换会剥离播放票据和未核身份。原始导出只在本地读，勿抄入共享简报。索引缺源须先重连原件，不根据同名文件合并时码。

## 拿到候选后

`candidates` 是回看安排。in/out 为首末观察边界，review_in/review_out 是前后各加两秒并受原件长度限制的建议播放范围。gaps_to_review 列出观察点之间尚需连看的部分。排序只按同类待看间隙总长、源标识和时间，不能代替创作选择。`leads` 仅供定位，`tasks` 列待找动作。缺证据保留缺口。

原速看听起势、峰值、回应、末字和呼吸。比较早切与延长各自得到和丢掉什么。需硬性保护的区间由导演另行确认后登记进 [field_actions](field-cut.md)，再按实际时间线验覆盖。换原件或换题时清空或更新旧观察和本期意图。
