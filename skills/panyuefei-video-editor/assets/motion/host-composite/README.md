# 潘谈 · 真人融合动效 1.0.0

这八项共用一个本地引擎。正式目录的每项都有独立的版本、调用名、换题参数、示例及原剪时码。作者已指定开发入库，单个试样还没有被选作常用默认样式。不要用本片示例画面代替新项目的实际产品、数字或本人动作。

## 从口播到选版

先标动作与同期声。试用前执行 `python3 scripts/host_motion.py --spoken "这次成交同比增长 407%"`，这一步只给检查问题。如果要依原声选用，在 `brief.motion_scenes` 里写清实际口播、来源、关注点和版本。若省略标签，将依据实际选版或口播提示检索。只有写入具体版本才会进入本次渲染和审片。

```json
{"id":"报数","spoken":"成交同比增长407%","requires_original_footage":true,
 "composite":{"cue":"407%","source":"本期母片 A 的报数段及对应录屏","focus":"右手报数，单位和手同时可见"},
 "use_template":"host-metric@1.0.0"}
```

对照剪辑方案里的 `scene_guard`，在 `brief.source_cues` 填入本期要保住的原话、表演、转折和证据。把每一次出现的动作、画面与原始来源带到 `motion_checks`，按本项的三个检查点逐帧复核前后衔接。口播录音不带人物时，不强行套用前四种及第七种。

## 本机渲染

从本机统一库复制对应目录的参数文件到新项目，或者从同目录 `presets.json` 按编号取一个对象。所有源路径相对新参数文件。换好本期素材再执行。命令从剪辑技能根目录运行。

```sh
python3 scripts/host_motion.py --config 本期参数.json --output 动效预览.mp4
python3 scripts/host_motion.py --plan 本期方案.json --scene 报数 --config 本期参数.json --output 动效轨.mp4 --mute
```

默认取原口播声音，已有原声轨时用 `--mute`，避免叠音。模板只有内容窗，不重复加栏目外框、常规字幕或配乐。使用 920×768 内容窗，默认 25 帧/秒。支持本地 Python 3、Pillow、NumPy、FFmpeg（系统路径、FFMPEG 环境变量或 imageio-ffmpeg）。本机已有独立运行环境。字体使用 macOS 苹方等，换系统可在 fonts 里指定 cn、en、big、num 各字体路径。头后大字使用 macOS 12+ 的 Vision 与 Swift 编译器，缺少运行环境时停止并提示，不能直接把大字盖到脸上。私人插件打包程序与中性参数，不打包账户、录屏、原始人像或字体。

## 每个镜头怎么换

- `source` 是本期口播文件，`start` 是源入点，`duration` 是成片长度，`beats` 中每个数字是相对段首的秒数。单位不要混用。原片或画面不够长时回到素材重选。真人母片优先横屏 16:9，按中间裁成内容窗，用 center 和 zoom 校核人物构图。
- `screen` 可用本地录屏或经核实的截图。录屏按 540×1174 居中填充。先按这个比例检查隐私、弹窗和裁切。screen_start 为录屏入点，screen_speed 为播放倍率。roi 与 redact 使用左上原点的归一化矩形 [左,上,右,下]，redact 可填多组区域。抬起的卡片来自真实页面。默认示意矩形不适合所有录屏。
- `accent` 可替换强调色。手势方向和时间由剪辑者看过原片后指定。没有自动追踪指尖或识别统计真伪。用手机号、昵称等敏感信息测试前先在本地做脱敏。封面在 `cover` 指定的秒取帧。

| 调用编号 | 节拍顺序 | 换题要点 |
|---|---|---|
| host-metric | 场景、数字 | context、scope、value、caption、metric_source。数字贴在手势之外，另登记统计来源。 |
| behind-title | 头后出字 | title、title_y。逐帧抠像后再叠回人物。中文用短词，英文建议 4 到 8 个字母。 |
| host-list | 三次列举 | labels 共三项。保留数指动作，第三项给回看时间。 |
| gesture-words | 三处指向 | labels 与 positions 各三项，每个位置为 [横向比例,纵向比例,倾角度数]。protected 填脸和手等保护矩形，核完静态排版再检查运动过程。 |
| phone-popout | 结果出现在原页之后 | roi 指目标卡片。检查拉近与回落两端，不能取到加载、系统菜单或其他商品。 |
| ui-spotlight | 目标抬起、用途说明 | roi、viewport_y、callout。purpose 固定为 guide，查到某一单等实测结论另配结果。 |
| host-causal | 因一、果一、因二、果二 | labels 四项。上一句的结果为下一句铺垫，检查时带上手势。 |
| entry-summary | 四入口、汇总词 | labels 与 icons 各四项，再填 conclusion。图标可选 search、wallet、video、live、store、chat。概念示意不能替代实录。 |

## 交接边界

在剪辑项目保留原片、独立口播轨、原始界面和参数，修改本项内部效果需重渲。示例 MP4 是合成输出，不代表剪映内可拆字或可直接修改遮罩。工程交接按本期要求另做原素材映射。
