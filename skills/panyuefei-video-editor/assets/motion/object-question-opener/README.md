# 物件演出开头的问题 1.0.0

让观众先认出本期物件，再看到引发问题的变化，最后听潘用这一期的原话接住。实拍里的手可以拉铺一层床套；另一个题目可先制作书廊或散开再合拢的车身部件，再把已经完成的运动镜头交给此模板。

## 选择本期素材

在导演简报 `motion_scenes` 中填实录 `spoken`、标签 `物件开场` 与 `object_opener`。其中 `object` 为能看见的物件，`question` 为这个变化要提出的问题，`change` 描述可见动作，`pickup` 为真人承接的连续原话，`source` 为各镜头可追溯的来源，`material` 可取“实拍”“视觉示意”“实拍与示意”。场景指定 `requires_original_footage: true` 时选全实拍。导演选用后绑定 `object-question-opener@1.0.0`。监督填写 `pickup`、`material`，依次在成片中的“物件”“变化”“真人接话”三处写下实际观察和时码，再写明怎样切到下一拍。

## 渲染

使用 Python 3 和带 libass、libx264、AAC 的 FFmpeg。可在 PATH 找到 FFmpeg，也可设置 FFMPEG 环境变量。命令输出本期片段，默认使用源片的实录或节目混音。

```sh
python3 render.py 本期.json 输出/本期物件开场.mp4
```

例如已保有整幅竖屏的三段影片，配置可写成：

```json
{
  "template": "object-question-opener@1.0.0", "fps": 25,
  "object": "床套", "question": "为什么掀起的是其中一层？",
  "layout": {"canvas": [720,1280], "window": [0,0,720,1280]},
  "audio": {"file": "本期连续混音.wav", "in": 0},
  "shots": [
    {"role":"object", "file":"看到整张床.mp4", "in":0, "frames":25},
    {"role":"change", "file":"手掀起一层.mp4", "in":1.4, "frames":35},
    {"role":"host", "file":"本人解释.mp4", "in":0.2, "frames":50}
  ],
  "captions": []
}
```

`audio.in`、`shots[].in` 用秒。镜头使用时长和字幕入出点用帧。角色 `object`、`change`、`host` 至少各出现一次且初次出现按此顺序。随后仍可回人物、细节 `detail` 或结果 `result`。`anchor` 用两个 0～1 数值决定等比裁切后保留何处，`crop_scale` 可调近景。`hold_tail_frames` 在指定镜头的总帧数内延长末帧，适用于已有原片的下一个画面提前抢进但当句还没有收口。

本期另需叠栏目框时，给 `layout` 加透明图片 `overlay`、栏目框内的 `window` 左上宽高、`caption_center` 字幕中心、`font` 和 `font_size`。`captions` 以 `[入帧, 出帧, 原话]` 排列。保留已包装的原片时整幅输入，字幕沿用原片。本地正式样片有床套重剪与错书复现两套配置，另有拼车原剪供看接点。监看时同时看脸和手的裁切、画音何时相接及原话是否完整。
