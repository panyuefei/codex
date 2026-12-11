"""Compare declared music sources with the rendered mix, independently of track names.

Times are programme seconds. Linear gain and source offsets come from the supplied
timeline. Signed waveform projection estimates the contribution of each source;
this is a signal check, never a listening claim.
"""
import argparse
from array import array
from bisect import bisect_right
import io
import json
import os
import math
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import wave


RATE = 4000
DRIFT = int(0.06 * RATE)
BLOCK = 24
WINDOW = 2


def number(value):
    if isinstance(value, bool) or not math.isfinite(float(value)) or float(value) < 0:
        raise ValueError("音轨含无效时间或增益")
    return float(value)


def decoder(explicit):
    options = [explicit] if explicit else [
        os.environ.get("FFMPEG_BINARY"), shutil.which("ffmpeg"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg",
        "/Applications/CapCut.app/Contents/Resources/ffmpeg"]
    return next((str(p) for p in options if p and Path(p).is_file()), None)


def read_native_music(timeline, root):
    """Read only music-relevant fields from the referenced CapCut document."""
    ref = timeline.get("native_readback_document")
    if not ref:
        return {}
    try:
        path = (root / Path(ref).expanduser()).resolve()
        doc = json.loads(path.read_text())
        materials = {m["id"]: m for group in doc["materials"].values() if isinstance(group, list)
                     for m in group if isinstance(m, dict) and "id" in m}
        rows = {}
        for track in doc["tracks"]:
            if track.get("type") != "audio":
                continue
            for segment in track.get("segments", []):
                source = materials.get(segment.get("material_id"), {}).get("path", "")
                if source.startswith("##") and "##/" in source:
                    # Draft-relative paths are materialized in the exported source manifest.
                    project = next((parent.parent for parent in path.parents if parent.name == "Timelines"), None)
                    if project is None:
                        continue
                    source = str(project / source.split("##/", 1)[1])
                rows[segment["id"]] = (segment, Path(source))
        return rows
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def has_absolute_curve(cue, readback):
    # A newer UI save can change another track. Verify this exact segment rather
    # than inheriting gain semantics from a filename or a similar-looking curve.
    if not readback:
        return False
    segment, path = readback
    try:
        if path.resolve() != cue["path"] or abs(segment["volume"]-cue["gain"]) > 1e-6:
            return False
        for clock, key, val in [("target_timerange","start",cue["at"]),
                                ("target_timerange","duration",cue["duration"]),
                                ("source_timerange","start",cue["source"])]:
            if abs(segment[clock][key]/1e6-val) > 2e-6:
                return False
        curves = [g["keyframe_list"] for g in segment["common_keyframes"]
                  if g.get("property_type") == "KFTypeVolume"]
        if len(curves) != 1 or len(curves[0]) != len(cue["curve"]):
            return False
        for k, (time, value) in zip(sorted(curves[0], key=lambda x: x["time_offset"]), cue["curve"]):
            if (k.get("curveType") != "Line" or len(k["values"]) != 1 or
                    abs(k["time_offset"]/1e6-cue["source"]-time) > 2e-6 or
                    abs(k["values"][0]-value) > 1e-6):
                return False
        return True
    except (KeyError, IndexError, TypeError, ValueError):
        return False


def normalize(cue, root, native, native_segments=None):
    raw = cue["path" if native else "source"]
    path = Path(raw).expanduser()
    result = dict(path=(root / path).resolve(), source=number(cue["src" if native else "start"]),
                  at=number(cue["at"]), duration=number(cue["dur" if native else "duration"]),
                  gain=number(cue.get("volume", cue.get("gain", 1))),
                  fade_in=number(cue.get("fadeIn", 0)), fade_out=number(cue.get("fadeOut", 0)))
    if cue.get("speed", 1) != 1 or cue.get("reverse") or cue.get("muted"):
        raise ValueError("变速、反向或静音音乐须按实际编辑器的混音复核")
    envelope = {}
    for point in cue.get("keyframes", []):
        if point.get("property") != "volume":
            continue
        if point.get("easing", "linear") not in ("linear", None):
            raise ValueError("非线性音量曲线须按实际工程复核")
        envelope[number(point["time"])] = number(point["value"])
    result["curve"] = sorted(envelope.items())
    if envelope and result["gain"] != 1:
        readback = (native_segments or {}).get(cue.get("native_segment_id"))
        if native and has_absolute_curve(result, readback):
            result["gain_basis"] = "原生段音源、时段、基础音量和 KFTypeVolume 各点均与读回记录吻合；该曲线按绝对增益"
        elif cue.get("volume_keyframe_mode") == "absolute":
            result["gain_basis"] = "时间线明确声明绝对音量关键帧"
        else:
            raise ValueError("基础音量与关键帧并存，绝对增益语义尚未获得原生段或明确声明的支持")
    return result


def envelope(cue, time):
    curve = cue["curve"]
    gain = cue["gain"]
    if curve:
        index = bisect_right(curve, (time, math.inf))
        left_t, left_v = curve[max(0, index-1)]
        right_t, right_v = curve[min(index, len(curve)-1)]
        if right_t > left_t:
            gain = left_v + (right_v-left_v) * ((time-left_t)/(right_t-left_t))
        else:
            gain = left_v
    for seconds, length in [(time, cue["fade_in"]), (cue["duration"]-time, cue["fade_out"])]:
        if length:
            gain *= max(0, min(1, seconds/length))
    return gain


def samples(binary, path, start, length):
    # Same band and resampler for export and source; offsets can begin within a file.
    command = [binary, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
               "-ss", f"{start:.8f}", "-i", str(path), "-t", f"{length:.8f}", "-map", "0:a:0",
               "-af", "highpass=f=300", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", "-f", "wav", "-"]
    result = subprocess.run(command, capture_output=True, timeout=75)
    if result.returncode:
        raise ValueError(f"无法解码音源 {path.name}")
    with wave.open(io.BytesIO(result.stdout)) as decoded:
        audio = array("h", decoded.readframes(round(length*RATE)+RATE))
    if sys.byteorder != "little":
        audio.byteswap()
    return audio


def scale_reference(raw, cue, start):
    # 25 ms gain interpolation preserves frame-scale ramps and avoids per-sample lookups.
    step = RATE // 40
    scaled = array("f")
    for pos in range(0, len(raw), step):
        size = min(step, len(raw) - pos)
        a = envelope(cue, start + pos/RATE)
        diff = (envelope(cue, start + (pos+size)/RATE) - a)/size
        scaled.extend(raw[pos+j]*(a+j*diff) for j in range(size))
    return scaled


def choose_lag(ref, mix, offset):
    first = max(0, DRIFT-offset)
    stop = min(len(ref), len(mix)-offset-DRIFT)
    if stop <= first:
        return 0
    # Prioritize intervals where the reference should be observable through speech.
    # Samples within each slice are weighted by the local output power, so one loud
    # voice syllable cannot displace the synchronization for the rest of the cue.
    slices = []
    for pos in range(first, stop-RATE//5+1, RATE//5):
        indices = range(pos, pos+RATE//5, 5)
        xpower = sum(ref[i]**2 for i in indices)
        ypower = sum(mix[i+offset]**2 for i in indices)
        if xpower > 16**2*len(indices) and ypower >= .25*xpower:
            slices.append((xpower/ypower, pos, ypower/len(indices)))
    if not slices:
        return 0
    weighted = []
    for _, pos, power in sorted(slices,reverse=True)[:18]:
        weighted.extend((i+offset,ref[i]/power) for i in range(pos,pos+RATE//5,5))
    def score(lag):
        return sum(w*mix[i+lag] for i,w in weighted)
    return max(range(-DRIFT,DRIFT+1), key=lambda lag: (score(lag),-abs(lag)))


def projected_window(ref, mix, offset, start, stop):
    gains, px_total, py_total, xy_total = [], 0, 0, 0
    # Different speech syllables vary independently; measure signed contributions separately.
    for left in range(start, stop, RATE//5):
        right = min(left+RATE//5, stop)
        if right-left < RATE//10:
            continue
        x = ref[left:right]
        y = mix[left+offset:right+offset]
        energy = sum(v*v for v in x)
        if energy < len(x) * 16**2:  # intended source below -66 dBFS in the analysis band
            continue
        dot = sum(a*b for a,b in zip(x,y))
        gains.append(dot/energy)
        px_total += energy
        py_total += sum(v*v for v in y)
        xy_total += dot
    if len(gains) < 3:
        return {"outcome":"unverified","reason":"可比较的源信号太短或太弱"}
    ratio = statistics.median(gains)
    ordered = sorted(gains)
    upper = ordered[math.ceil(.8*len(ordered))-1]
    corr = xy_total / max(1, math.sqrt(px_total*py_total))
    out = dict(relative_db=round(20*math.log10(max(.001, ratio)),2), correlation=round(corr,4))
    if upper < .50 and ratio < .42:  # at least 80% of independent subwindows agree
        out["outcome"] = "weak"
    elif .5 <= ratio <= 2 and corr >= .08:
        out["outcome"] = "match"
    else:
        out["outcome"] = "unverified"
        out["reason"] = "混合声使源成分或目标增益不足以确认"
    return out


def measure_cue(binary, video, cue):
    at, duration = cue["at"], cue["duration"]
    windows = []
    for block in range(0, math.ceil(duration), BLOCK):
        span = min(BLOCK, duration-block)
        raw = samples(binary, cue["path"], cue["source"]+block, span)
        ref = scale_reference(raw, cue, block)
        pad = min(DRIFT/RATE, at+block)
        mix = samples(binary, video, at+block-pad, span+pad+DRIFT/RATE)
        if len(ref) < round(span*RATE)-RATE//16 or len(mix) < round((span+pad)*RATE)-RATE//16:
            raise ValueError("实际可解码音轨短于声明时段")
        shift = round(pad*RATE)
        lag = choose_lag(ref, mix, shift)
        base = shift+lag
        for pos in range(0, round(span*RATE), WINDOW*RATE):
            left = max(pos, -base)
            right = min(pos+WINDOW*RATE, len(ref), len(mix)-base)
            if right-left < .6*RATE:
                windows.append(dict(start=round(at+block+pos/RATE,3),end=round(min(at+duration,at+block+span),3),
                                    outcome="unverified",reason="可比较时段短于 0.60 秒"))
                continue
            window = projected_window(ref,mix,base,left,right)
            window.update(start=round(at+block+pos/RATE,3), end=round(at+block+right/RATE,3),
                          offset_ms=round(lag*1000/RATE,2))
            windows.append(window)
    return windows


def weak_ranges(windows):
    runs = []
    for w in windows:
        if w["outcome"] != "weak":
            continue
        if runs and abs(w["start"]-runs[-1][1]) < .08:
            runs[-1][1] = w["end"]
        else:
            runs.append([w["start"],w["end"]])
    return runs


def audit_music(video, timeline, root, *, ffmpeg=None, expected=False):
    result = dict(status="not_applicable", listened=False, findings=[], cues=[], gaps=[],
                  measurement="带限单声道源成分与目标增益比较；match 表示有源匹配且未定位持续偏弱段。覆盖见各窗口。")
    native = "shots" in timeline and "clips" not in timeline
    def finding(code, at, end, msg):
        result["findings"].append(dict(id=code,start=at,end=end,message=msg))
    try:
        cues = [x for x in timeline.get("audio",[]) if x.get("kind")=="music"] if native else timeline.get("music",[])
        if not cues:
            if expected:
                result["status"] = "needs_review"
                finding("bgm-no-source",0,None,"本片要求配乐，时间线未提供可对验的配乐源；合成在原轨的音乐须实听确认")
            return result
        binary = decoder(ffmpeg)
        if not binary:
            raise ValueError("没有可用 FFmpeg，未分析最终导出音频")
        native_segments = read_native_music(timeline, Path(root)) if native else {}
        for idx, raw in enumerate(cues):
            row = {"index":idx, "windows":[]}
            result["cues"].append(row)
            try:
                if not isinstance(raw, dict):
                    raise ValueError("配乐条目格式不正确")
                row["track"] = str(raw.get("track", ""))
                cue = normalize(raw, Path(root), native, native_segments)
                if "gain_basis" in cue:
                    row["gain_basis"] = cue["gain_basis"]
                row.update(source=cue["path"].name,start=cue["at"],end=round(cue["at"]+cue["duration"],3))
                if not cue["duration"] or (cue["curve"] and not any(v for _,v in cue["curve"])) or (not cue["curve"] and not cue["gain"]):
                    row["skip"] = "此段没有正增益音乐意图"
                    continue
                row["windows"] = measure_cue(binary, Path(video), cue)
                row["window_counts"] = {
                    status: sum(w["outcome"] == status for w in row["windows"])
                    for status in ("match", "weak", "unverified")
                }
                for n,(a,b) in enumerate(weak_ranges(row["windows"])):
                    finding(f"bgm-source-weak-{idx+1}-{n+1}",a,b,
                            f"配乐第{idx+1}段的源成分比时间线目标明显偏弱，请回听实际导出")
                if not any(w["outcome"] in ("weak","match") for w in row["windows"]):
                    result["gaps"].append(f"配乐第{idx+1}段缺少足以比较的窗口")
            except (ValueError,KeyError,OSError,TypeError,EOFError,wave.Error,subprocess.SubprocessError) as e:
                result["gaps"].append(f"配乐第{idx+1}段未验：{e}")
        if not result["gaps"] and not any(c["windows"] for c in result["cues"]) and expected:
            result["gaps"].append("所有配乐均未声明正增益")
    except (ValueError,OSError,TypeError,AttributeError) as e:
        result["gaps"].append(str(e))
    if result["findings"]:
        result["status"]="needs_review"
    elif result["gaps"]:
        result["status"]="unverified"
    elif any(c["windows"] for c in result["cues"]):
        result["status"]="match"
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--timeline",required=True,type=Path)
    parser.add_argument("--video",required=True,type=Path)
    parser.add_argument("--ffmpeg")
    parser.add_argument("--expected",action="store_true")
    parser.add_argument("--out",type=Path)
    args=parser.parse_args()
    result=audit_music(args.video,json.loads(args.timeline.read_text()),args.timeline.resolve().parent,
                       ffmpeg=args.ffmpeg,expected=args.expected)
    txt=json.dumps(result,ensure_ascii=False,indent=2)+"\n"
    if args.out:
        args.out.write_text(txt)
    else:
        print(txt,end="")
