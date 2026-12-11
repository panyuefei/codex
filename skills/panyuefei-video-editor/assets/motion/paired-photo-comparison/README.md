# 实拍样张比较 1.1.0

先让人看到是谁拿什么设备在什么地方拍，再在同一句真实口播里看到拍到的结果。若递过来的两块屏幕已清楚可辨，保留手和人脸。原片里两张照片已经在手和背景前依次出现时，保留原来的剪法。

导演在 `motion_scenes` 里用 `tags: ["实拍样张比较"]`，给 `spoken` 填本次实录原句。`field_take` 中分别填写 `source`（可追溯到本次实录的素材编号或路径和源时段）、`action`（拍摄者和实际取景动作）、`result`（观众能在画面里核对的两份真实结果）。可同时设 `requires_original_footage: true`。选中后绑定 `paired-photo-comparison@1.1.0`。监督将 `field_source` 对回 `field_take.source`，在成片时码下分别记录“现场动作”和“实际结果”，最后交代听到哪句、怎样接走。

## 运行

配置路径相对其自身所在目录解析。给本期带原声与节目版式的底片，留出人与设备的位置。需要替换的镜头写入 `inserts`。工具从底片连续保留一次音轨，补入镜头使用静音画面。独立的真人声、音乐和字幕可继续保留在剪辑工程。Python 3.8 及以上，FFmpeg 需支持 libx264、AAC。可用系统 PATH 或 FFMPEG 环境变量指定 FFmpeg。

```sh
python3 render.py 本期.json
```

```json
{
  "template": "paired-photo-comparison", "version": "1.1.0",
  "fps": 25, "source": "本期现场底片.mp4", "source_in_sec": 0,
  "length_frames": 125, "stage": [0, 360, 720, 480],
  "inserts": [{"kind": "footage", "at": 55, "length": 70,
               "file": "同场举屏特写.mp4", "in_sec": 1.4, "fit": "contain"}],
  "output": "本期-实拍样张比较.mp4"
}
```

`stage` 为底片中的左、上、宽、高像素。`source_in_sec` 与 `in_sec` 以秒计，`at`、`length` 和 `length_frames` 是帧。`contain` 完整保留画面，`cover` 填满并裁切，需看清两台设备的有效画面。原剪本身讲清过程时用 `inserts: []`。已获确认的悉尼例用两段同场补镜，福清例保留原剪。只有在构图中确有空位时，才可用 `photo_pair`、`files: ["本次样张A.jpg", "本次样张B.jpg"]` 与 `fit` 填到实测的空位，检查脸、手、设备和画外音引出的证据。两图原始归属未核实，沿用原片呈现。

`head_caption` 可借同一句、同一位置的字幕修正片段边界，格式为 `{"frames": 6, "donor_frame": 8, "rect": [62, 757, 596, 58]}`。`hold_tail_frames` 可在下一场提前露出的边帧处沿用当前镜头的最后一帧。仅在实际素材存在相应问题时使用。
