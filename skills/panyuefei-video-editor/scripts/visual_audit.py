#!/usr/bin/env python3
"""Read the decoded display frames of an export, measure brief dark events,
and produce time-labelled colour contact sheets. Candidates need editorial review.
"""
import argparse
from bisect import bisect_left, bisect_right
from collections import namedtuple
from fractions import Fraction
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory

PROFILE = namedtuple("Profile", "black delta_rows soft_rows delta_cols soft_cols")
GLYPHS = dict(zip("0123456789:.F", (
    "111101101101111", "010110010010111", "111001111100111", "111001011001111",
    "101101111001001", "111100111001111", "111100111101111", "111001001001001",
    "111101111101111", "111101111001111", "000010000010000", "000000000000010",
    "111100110100100")))
LUT = {t: bytes(255 if v <= t else 0 for v in range(256)) for t in (23, 46)}
PER_PAGE = 16


def program(name, provided):
    candidates = [provided] if provided else [shutil.which(name),f"/opt/homebrew/bin/{name}",f"/usr/local/bin/{name}"]
    if name=="ffmpeg" and not provided:
        try:
            import imageio_ffmpeg
            candidates.append(imageio_ffmpeg.get_ffmpeg_exe())
        except ImportError:
            pass
        candidates.extend(sorted((Path.home()/".cache/uv/archive-v0").glob(
            "*/imageio_ffmpeg/binaries/ffmpeg-macos-*")))
    if not provided:
        candidates.append(f"/Applications/CapCut.app/Contents/Resources/{name}")
    for item in candidates:
        if item and os.access(item, os.X_OK) and Path(item).is_file():
            return str(item)
    raise ValueError(f"{name} 不可用")


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(cmd, **kwargs):
    result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
    if result.returncode:
        raise ValueError(result.stderr.decode(errors="replace")[-800:] or "媒体工具退出异常")
    return result.stdout


def media_frames(path, ffprobe):
    fields = ("stream=width,height,avg_frame_rate,nb_frames,duration,sample_aspect_ratio:"
              "stream_side_data=rotation:frame=best_effort_timestamp_time,duration_time,pkt_duration_time")
    meta = json.loads(run([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_frames",
                           "-show_entries", fields, "-of", "json", str(path)]))
    stream = meta["streams"][0]
    frames = meta["frames"]
    if not frames or any("best_effort_timestamp_time" not in f for f in frames):
        raise ValueError("视频缺少可用的逐帧显示时间")
    offset = float(frames[0]["best_effort_timestamp_time"])
    times = [float(f["best_effort_timestamp_time"]) - offset for f in frames]
    if any(b <= a for a, b in zip(times, times[1:])):
        raise ValueError("显示时间没有严格递增，无法证明逐帧覆盖")
    declared = stream.get("nb_frames")
    if declared not in (None, "N/A") and int(declared) != len(times):
        raise ValueError(f"解码帧数 {len(times)} 与文件声明 {declared} 不同")
    nominal = float(Fraction(stream["avg_frame_rate"]))
    if not math.isfinite(nominal) or nominal <= 0:
        raise ValueError("未取得有效帧率")
    last = frames[-1]
    duration = float(last.get("duration_time") or last.get("pkt_duration_time") or 1/nominal)
    if duration <= 0:
        duration = 1/nominal
    sar = stream.get("sample_aspect_ratio")
    aspect = float(Fraction(sar.replace(":", "/"))) if sar not in (None, "0:1", "N/A") else 1
    width, height = stream["width"] * aspect, stream["height"]
    rotation = next((int(x["rotation"]) for x in stream.get("side_data_list", []) if "rotation" in x), 0)
    if rotation % 180:
        width, height = height, width
    scale = min(1.0, 288/max(width, height))
    return times, times[-1] + duration, nominal, max(2, round(width*scale/2)*2), max(2, round(height*scale/2)*2)


def decoded_frames(video, ffmpeg, width, height):
    command = [ffmpeg, "-nostdin", "-loglevel", "error", "-xerror", "-i", str(video), "-map", "0:v:0",
               "-an", "-sn", "-dn", "-vf", f"scale={width}:{height}:flags=area", "-fps_mode", "passthrough",
               "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    with TemporaryDirectory() as scratch:
        with (Path(scratch)/"decode.log").open("w+b") as errors:
            p = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors)
            try:
                stride = width * height * 3
                while True:
                    frame = p.stdout.read(stride)
                    if not frame:
                        break
                    if len(frame) != stride:
                        raise ValueError("解码在一帧内中断")
                    yield frame
                if p.wait():
                    errors.seek(0)
                    raise ValueError("视频解码失败：" + errors.read()[-500:].decode(errors="replace"))
            finally:
                p.stdout.close()
                if p.poll() is None:
                    p.kill()
                p.wait()


def pixel_bounds(roi, w, h):
    x, y, width, height = roi or (.075, .10, .85, .80)
    if not all(math.isfinite(v) for v in (x,y,width,height)) or min(x,y) < 0 or min(width,height) <= 0 or x+width > 1.000001 or y+height > 1.000001:
        raise ValueError("ROI 应为画面内归一化的 x,y,w,h")
    x1, x2, y1, y2 = round(x*w), round((x+width)*w), round(y*h), round((y+height)*h)
    if x2-x1 < 8 or y2-y1 < 8:
        raise ValueError("分析内窗太小，无法核准黑缝")
    return x1, x2, y1, y2


def dark_mask(rgb, threshold):
    table = LUT[threshold]
    r = int.from_bytes(rgb[::3].translate(table), "little")
    g = int.from_bytes(rgb[1::3].translate(table), "little")
    b = int.from_bytes(rgb[2::3].translate(table), "little")
    return (r & g & b).to_bytes(len(rgb)//3, "little")


def line_masks(lines, size):
    hard = soft = 0
    for i, line in enumerate(lines):
        count = line.count(255)
        if count >= .65*size:
            soft |= 1 << i
            if count >= .88*size:
                hard |= 1 << i
    return hard, soft


def profile(rgb, w, h, bounds):
    x1, x2, y1, y2 = bounds
    mask = dark_mask(rgb, 46)
    cw, ch = x2-x1, y2-y1
    local = b"".join(mask[y*w+x1:y*w+x2] for y in range(y1,y2))
    black = False
    if mask.count(255) >= len(mask)*.97 or local.count(255) >= len(local)*.97:
        deep = dark_mask(rgb, 23)
        inner_count = sum(deep[y*w+x1:y*w+x2].count(255) for y in range(y1,y2))
        black = deep.count(255) >= len(deep)*.97 or inner_count >= len(local)*.97
    rh, rs = line_masks((local[y:y+cw] for y in range(0,len(local),cw)),cw)
    vh, vs = line_masks((local[x::cw] for x in range(cw)),ch)
    return PROFILE(black,rh,rs,vh,vs)


def bands(mask, minimum):
    while mask:
        low = mask & -mask
        first = low.bit_length()-1
        tail = mask >> first
        length = ((tail+1) & -(tail+1)).bit_length()-1
        run_mask = ((1 << length)-1) << first
        if length >= minimum:
            yield first, length, run_mask
        mask ^= run_mask


def intervals(indices):
    start = None
    previous = None
    for n in indices:
        if start is not None and n != previous + 1:
            yield start, previous
            start = None
        if start is None:
            start = n
        previous = n
    if start is not None:
        yield start, previous


def detect(profiles, times, duration, bounds):
    n = len(profiles)
    findings, edge = [], []
    def row(kind, first, last, evidence):
        stop = times[last+1] if last+1<n else duration
        return dict(id=f"{kind}-{first}-{last}",kind=kind,start_frame=first,end_frame=last,
                    start_seconds=round(times[first],6),end_seconds=round(stop,6),evidence=evidence)
    for first,last in intervals(i for i,p in enumerate(profiles) if p.black):
        item = row("dark_interval",first,last,"实际整帧或分析内窗至少 97% 像素的三个通道均不高于 23/255。")
        if (first==0 or last==n-1) and last-first+1<n:
            edge.append(item)
        else:
            findings.append(item)
    # New dark stripes must appear abruptly and mostly clear within half a second;
    # pre-existing letterbox bars and a lasting hard cut do not satisfy both tests.
    x1,x2,y1,y2 = bounds
    flashes = {}
    for i in range(1,n-1):
        p=profiles[i]
        if p.black or profiles[i-1].black:
            continue
        before=profiles[i-1]
        older=profiles[max(0,i-2)]
        limit=min(n-1,bisect_right(times,times[i]+.50)-1)
        for axis,hard,pre,older_mask,softidx,span in (
            ("横",p.delta_rows,before.soft_rows,older.soft_rows,2,y2-y1),
            ("纵",p.delta_cols,before.soft_cols,older.soft_cols,4,x2-x1)):
            for first,length,mask in bands(hard & ~(pre|older_mask), max(2,round(span*.015))):
                for j in range(i+1,limit+1):
                    later = profiles[j][softidx] | profiles[min(j+1,n-1)][softidx]
                    if bin(later & mask).count("1") > length*.25:
                        continue
                    if not any(k.black for k in profiles[i:j+1]):
                        flashes.setdefault((i,j-1),set()).add(axis)
                    break
    groups=[]
    for (first,last), axes in sorted(flashes.items()):
        if groups and first<=groups[-1][1]+1:
            prev=groups[-1]
            prev[1]=max(last,prev[1]);prev[2].update(axes)
        else:
            groups.append([first,last,set(axes)])
    for first,last,axes in groups:
        findings.append(row("brief_dark_band",first,last,
          f"新出现的{'、'.join(sorted(axes))}向暗带横跨对应内窗至少 88%，随即收回。请看连续帧判断是设计动作、黑缝还是遮挡。"))
    return sorted(findings,key=lambda f:f["start_frame"]), edge


def stamp(frame, w, h, index, seconds):
    bar = bytearray([16])*(w*18*3)
    value = round(seconds*1000)
    label = f"{value//60000:02}:{(value//1000)%60:02}.{value%1000:03} F{index}"
    step = 2 if len(label)*8+2<=w else 1
    for i,char in enumerate(label):
        for j,bit in enumerate(GLYPHS.get(char, "")):
            if bit!="1":
                continue
            x = 1+(i*4+j%3)*step
            y = 2+(j//3)*step
            if x+step>w:
                continue
            for delta in range(step):
                at=((y+delta)*w+x)*3
                bar[at:at+step*3]=b"\xe8"*(step*3)
    return frame+bar


class Sheets:
    def __init__(self, directory, kind, ffmpeg, w, h):
        self.directory=directory
        self.kind=kind
        self.ffmpeg=ffmpeg
        self.w=w
        self.h=h
        self.frames=[]
        self.index=[]
        self.pages=[]

    def add(self, frame, index, seconds):
        self.frames.append(stamp(frame,self.w,self.h,index,seconds))
        self.index.append({"frame":index,"seconds":round(seconds,6)})
        if len(self.frames)==PER_PAGE:
            self.flush()

    def flush(self):
        if not self.frames:
            return
        dest=self.directory/f"{self.kind}-{len(self.pages)+1:04}.jpg"
        run([self.ffmpeg,"-y","-nostdin","-v","error","-f","rawvideo","-pixel_format","rgb24",
             "-video_size",f"{self.w}x{self.h+18}","-i","-","-vf","tile=4x4:padding=2:margin=2:color=black",
             "-frames:v","1","-q:v","4",str(dest)],input=b"".join(self.frames))
        self.pages.append({"path":str(dest.resolve()),"frames":self.index})
        self.frames=[]
        self.index=[]


def readback_windows(findings, boundary_seconds, times, duration):
    groups=[]
    for f in findings:
        a,b=f["start_frame"], f["end_frame"]
        # Long black interiors are documented at both edges; the 2 fps overview
        # shows the sustained middle. Short events are retained frame by frame.
        edges=[(a,b)] if f["end_seconds"]-f["start_seconds"]<=1.5 else [(a,a),(b,b)]
        for left,right in edges:
            groups.append(dict(reason=f["id"],first=max(0,left-4),last=min(len(times)-1,right+4)))
    for value in sorted(set(boundary_seconds)):
        value=float(value)
        if not math.isfinite(value) or value<0 or value>duration+.0001:
            raise ValueError("边界时间落在输出片段之外")
        i=min(len(times)-1,bisect_left(times,value))
        groups.append(dict(reason="edit_boundary",seconds=round(value,6),
                           first=max(0,i-4),last=min(len(times)-1,i+4)))
    return groups


def write_report(path, report):
    with NamedTemporaryFile("w",dir=path.parent,encoding="utf-8",delete=False) as f:
        tmp=Path(f.name)
        try:
            json.dump(report,f,ensure_ascii=False,indent=2)
            f.write("\n");f.flush();os.fsync(f.fileno())
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    os.replace(tmp,path)


def scan_video(video, *, output_dir=None, roi=None, ffmpeg=None, ffprobe=None, boundary_seconds=()):
    """Screen the actual decoded export. ROI coordinates are fractions of the oriented picture."""
    import uuid
    video=Path(video)
    out=Path(output_dir) if output_dir is not None else None
    report={"schema":"pantan.visual-audit.v1","status":"unverified","video_sha256":None,
            "coverage":{},"findings":[],"boundary_dark_intervals":[],"readback_windows":[],
            "artifacts":{"overview_sheets":[],"candidate_sheets":[]},
            "review_instruction":"按时标检查整片联系表，在可疑区和指定边界回看连续帧，并用原片手机尺度原速听看。"}
    image_dir=None
    try:
        if out:
            out.mkdir(parents=True,exist_ok=True)
        identity=video.stat()
        report["video_sha256"]=sha256_file(video)
        executable=program("ffmpeg",ffmpeg)
        probe=program("ffprobe",ffprobe)
        times,duration,fps,w,h=media_frames(video,probe)
        bounds=pixel_bounds(roi,w,h)
        sample_indexes={0,len(times)-1}
        # Sample the frame presented at each exact half-second of wall time.
        for tick in range(1,math.ceil(duration*2)):
            sample_indexes.add(max(0,bisect_right(times,tick*.5)-1))
        if out:
            image_dir=out/("frames-"+uuid.uuid4().hex[:12])
            image_dir.mkdir()
            overview=Sheets(image_dir,"overview",executable,w,h)
        profiles=[]
        for i,frame in enumerate(decoded_frames(video,executable,w,h)):
            if i>=len(times):
                raise ValueError("视频像素比时间戳记录多")
            profiles.append(profile(frame,w,h,bounds))
            if out and i in sample_indexes:
                overview.add(frame,i,times[i])
        if len(profiles)!=len(times):
            raise ValueError(f"像素仅覆盖 {len(profiles)} / {len(times)} 帧")
        findings,edge=detect(profiles,times,duration,bounds)
        windows=readback_windows(findings,boundary_seconds,times,duration)
        if out:
            overview.flush()
            report["artifacts"]["overview_sheets"]=overview.pages
            selected={i for g in windows for i in range(g["first"],g["last"]+1)}
            detail=Sheets(image_dir,"consecutive",executable,w,h)
            if selected:
                last=max(selected)
                frames=decoded_frames(video,executable,w,h)
                try:
                    for i,frame in enumerate(frames):
                        if i in selected:
                            detail.add(frame,i,times[i])
                        if i>=last:
                            break
                    else:
                        raise ValueError("生成连续复看片时出现提前结束")
                finally:
                    frames.close()
            detail.flush()
            report["artifacts"]["candidate_sheets"]=detail.pages
        end=video.stat()
        if (end.st_ino,end.st_mtime_ns,end.st_size)!=(identity.st_ino,identity.st_mtime_ns,identity.st_size):
            raise ValueError("巡检期间视频发生改变")
        report.update(status="complete",findings=findings,boundary_dark_intervals=edge,readback_windows=windows)
        report["coverage"]={"frames_scanned":len(profiles),"fps":fps,"duration_seconds":round(duration,6),
                            "first_seconds":0,"last_frame_seconds":round(times[-1],6),"sample_count":len(sample_indexes),
                            "sample_hz":2,"pixel_size":[w,h],"roi":list(roi) if roi is not None else [.075,.10,.85,.80],
                            "full_picture_screened":True,"timestamps":"decoded presentation timestamps"}
    except (OSError,ValueError,IndexError,KeyError,TypeError,ZeroDivisionError,subprocess.SubprocessError) as exc:
        report["error"]=str(exc)
        if image_dir:
            shutil.rmtree(image_dir,ignore_errors=True)
            report["artifacts"]={"overview_sheets":[],"candidate_sheets":[]}
    if out:
        try:
            write_report(out/"visual-audit.json",report)
        except OSError as exc:
            report.update(status="unverified",error=f"巡检报告未落盘：{exc}")
    return report


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--video",required=True,type=Path)
    parser.add_argument("--out-dir",type=Path)
    parser.add_argument("--roi",help="normalized x,y,width,height")
    parser.add_argument("--ffmpeg")
    parser.add_argument("--ffprobe")
    parser.add_argument("--boundary",type=float,action="append",default=[])
    a=parser.parse_args()
    try:
        roi=tuple(map(float,a.roi.split(","))) if a.roi else None
    except ValueError:
        parser.error("ROI 参数须为四个小数")
    result=scan_video(a.video,output_dir=a.out_dir,roi=roi,ffmpeg=a.ffmpeg,
                      ffprobe=a.ffprobe,boundary_seconds=a.boundary)
    print(json.dumps(result,ensure_ascii=False,indent=2))
    sys.exit(0 if result["status"]=="complete" else 2)
