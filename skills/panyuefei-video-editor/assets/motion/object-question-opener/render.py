"""Cut a moving object, its visible change, and the host's line against a real voice track."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def ffmpeg():
    path = os.environ.get('FFMPEG') or shutil.which('ffmpeg')
    if not path:
        path = next((Path.home()/'.cache/uv/archive-v0').glob('*/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-*'), None)
    if not path:
        raise SystemExit('Set FFMPEG to an executable with libass, libx264 and AAC.')
    return str(path)


def ass_time(frame, fps):
    centiseconds = round(frame * 100 / fps)
    secs, cs = divmod(centiseconds, 100)
    mins, ss = divmod(secs, 60)
    hours, mm = divmod(mins, 60)
    return f'{hours}:{mm:02d}:{ss:02d}.{cs:02d}'


def make_subtitles(data, frame_count, fps):
    canvas_w, canvas_h = data['canvas']
    x, y = data['caption_center']
    lines = [
        '[Script Info]', 'ScriptType: v4.00+', f'PlayResX: {canvas_w}',
        f'PlayResY: {canvas_h}', 'ScaledBorderAndShadow: yes', 'YCbCr Matrix: TV.709',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        f'Style: Bar,{data["font"]},{data["font_size"]},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
        '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text']
    prior = 0
    for cap in data['captions']:
        a, b, line = cap
        if not prior <= a < b <= frame_count or any(c in line for c in '{}\n\\'):
            raise ValueError('Caption must be one literal line within the edit.')
        prior = b
        lines.append(f'Dialogue: 0,{ass_time(a,fps)},{ass_time(b,fps)},Bar,,0,0,0,,{{\\pos({x},{y})}}{line}')
    return '\n'.join(lines) + '\n'


def render(config_path, destination):
    cfg = json.loads(config_path.read_text())
    if cfg.get('template') != 'object-question-opener@1.0.0':
        raise ValueError('Wrong template or version.')
    def media(value):
        return str((config_path.parent / value).resolve(strict=True))
    fps = cfg['fps']
    shots = cfg['shots']
    roles = [s['role'] for s in shots]
    if not (0 < fps <= 120 and all(role in roles for role in ['object','change','host'])):
        raise ValueError('An opening needs an identifiable object, a visible change and a host pickup.')
    if roles.index('object') > roles.index('change') or roles.index('change') > roles.index('host'):
        raise ValueError('Read the object and the change before the host pickup.')
    frame_count = sum(s['frames'] for s in shots)
    layout = cfg['layout']
    w, h = layout['canvas']; left, top, vw, vh = layout['window']
    if min(w,h,vw,vh) < 2 or vw%2 or vh%2 or min(left,top)<0 or left+vw>w or top+vh>h:
        raise ValueError('Invalid picture window.')
    duration = frame_count / fps
    args = []
    filters = []
    for i, shot in enumerate(shots):
        if shot['frames'] < 1 or shot['in'] < 0: raise ValueError('Invalid take length.')
        anchor_x, anchor_y = shot.get('anchor', [0.5,0.5])
        zoom = shot.get('crop_scale', 1)
        if not(0 <= anchor_x <= 1 and 0 <= anchor_y <= 1 and zoom >= 1):
            raise ValueError('Crop anchor is a relative position and crop_scale must be >= 1.')
        args.extend(['-ss',str(shot['in']),'-i',media(shot['file'])])
        width = f'trunc(min(iw\\,ih*{vw}/{vh})/{zoom}/2)*2'
        height = f'trunc(min(ih\\,iw*{vh}/{vw})/{zoom}/2)*2'
        hold = shot.get('hold_tail_frames', 0)
        if not 0 <= hold < shot['frames']:
            raise ValueError('A tail hold must extend a frame present in this take.')
        tail = f'tpad=stop={hold}:stop_mode=clone,' if hold else ''
        filters.append(f'[{i}:v:0]fps={fps},trim=end_frame={shot["frames"]-hold},{tail}setpts=PTS-STARTPTS,'
                       f'crop=w={width}:h={height}:x=(iw-ow)*{anchor_x}:y=(ih-oh)*{anchor_y},'
                       f'scale={vw}:{vh}:flags=lanczos,setsar=1,format=yuv420p[v{i}]')
    filters.append(''.join(f'[v{i}]' for i in range(len(shots))) + f'concat=n={len(shots)}:v=1:a=0[cut]')
    if layout.get('overlay'):
        graphic = len(shots)
        args.extend(['-loop','1','-framerate',str(fps),'-i',media(layout['overlay'])])
        filters.extend([f'[{graphic}:v:0]scale={w}:{h},format=rgba[frame]',
                        f'[cut]pad={w}:{h}:{left}:{top}:black[bed]',
                        '[bed][frame]overlay=shortest=1[show]'])
        stage = 'show'
        sound = graphic + 1
    else:
        if (left,top,vw,vh) != (0,0,w,h):
            raise ValueError('Preserving an existing frame requires a whole-canvas take.')
        stage = 'cut'
        sound = len(shots)
    audio = cfg['audio']
    args.extend(['-ss',str(audio['in']),'-i',media(audio['file'])])
    caps_filter = 'ass=captions.ass,' if cfg['captions'] else ''
    filters.extend([f'[{stage}]{caps_filter}format=yuv420p[out]',
                    f'[{sound}:a:0]atrim=duration={duration},asetpts=PTS-STARTPTS[a]'])
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        temp = Path(temp)
        caps = dict(layout, captions=cfg['captions'])
        if cfg['captions']:
            (temp/'captions.ass').write_text(make_subtitles(caps,frame_count,fps))
        scratch = temp/'sample.mp4'
        subprocess.run([ffmpeg(),'-v','error','-hide_banner','-filter_complex_threads','3',*args,
                        '-filter_complex',';'.join(filters),'-map','[out]','-map','[a]',
                        '-t',str(duration),'-c:v','libx264','-preset','fast','-crf','15',
                        '-c:a','aac','-ar','48000','-b:a','256k','-pix_fmt','yuv420p',
                        '-colorspace','bt709','-color_trc','bt709','-color_primaries','bt709',
                        '-movflags','+faststart',str(scratch)],check=True,cwd=temp)
        os.replace(scratch,destination)


if __name__ == '__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('configuration',type=Path);p.add_argument('output',type=Path)
    opts=p.parse_args()
    render(opts.configuration.resolve(),opts.output.resolve())
