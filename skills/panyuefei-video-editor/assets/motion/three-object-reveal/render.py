"""Render one versioned three-object-reveal clip to a 1020 × 1128 CapCut insert."""
import argparse
import json
import math
import os
import shutil
import subprocess
import tempfile
import wave
from contextlib import ExitStack
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ENGINE = Path(__file__).resolve().parent
WIDTH, HEIGHT, FPS = 1020, 1128, 25

def checked_input(filename):
    cfg = json.loads(filename.read_text())
    if (cfg['template_id'], cfg['version']) != ('three-object-reveal', '1.0.0'):
        raise ValueError('配置与引擎版本不匹配。')
    times = cfg['cue_local_seconds']
    duration = cfg['duration']
    if (not math.isfinite(duration) or duration <= 0 or not math.isfinite(cfg['source_in']) or cfg['source_in']<0
            or len(times)!=4 or not all(math.isfinite(v) for v in times) or times[0]<.85
            or min(b-a for a,b in zip(times,times[1:]))<.28 or duration-times[-1]<.58):
        raise ValueError('需要依次设置三次点名和一次总览，并在结尾留出阅读时间。')
    if abs(duration * FPS - round(duration * FPS)) > .001:
        raise ValueError('片段长度须能按25帧整帧导出。')
    for key in ('kicker','title','conclusion'):
        if not isinstance(cfg[key],str) or not cfg[key].strip(): raise ValueError(key)
    if len(cfg['labels'])!=3 or not all(isinstance(v,str) and v.strip() for v in cfg['labels']):
        raise ValueError('需要三个物件名称。')
    for key,limit in [('label_srgb',255),('material_rgb_linear',1.)]:
        rows = cfg[key]
        if len(rows)!=3 or any(len(row)!=3 or any(not 0<=v<=limit for v in row) for row in rows):
            raise ValueError(key)
    return cfg

def smooth(a,b,t):
    v=min(1.,max(0.,(t-a)/(b-a)))
    return v*v*(3.-2.*v)

def text(canvas,position,value,font,color,alpha=1.,anchor='lt'):
    if alpha>0:
        ImageDraw.Draw(canvas).text(position,value,font=font,anchor=anchor,fill=(*color,round(alpha*255)))

class Typesetter:
    def __init__(self,cfg,face):
        self.cues=cfg['cue_local_seconds']
        self.bounds=[0.,*self.cues]
        self.labels=cfg['labels']
        self.titles=[cfg['title'],*self.labels,cfg['conclusion']]
        self.colors=[tuple(map(round,row)) for row in cfg['label_srgb']]
        ping='pingfang' in face.name.casefold()
        def face_for(content,size,bold,max_width):
            while size>=22:
                f=ImageFont.truetype(str(face),size,index=(11 if bold else 3) if ping else 0)
                if f.getlength(content)<=max_width: return f
                size-=2
            raise ValueError(f'文字过长，需要改短后再出片：{content}')
        self.heads=[face_for(v,102,True,WIDTH-108) for v in self.titles]
        self.legends=[face_for(v,34,True,252) for v in self.labels]
        self.base=Image.new('RGBA',(WIDTH,HEIGHT))
        marker_size=cfg.get('kicker_size',26)
        if not isinstance(marker_size,int) or not 24<=marker_size<=48:
            raise ValueError('角标字号可选 24–48 像素。')
        prominent=marker_size>=40
        small=face_for(cfg['kicker'],marker_size,prominent,WIDTH-112)
        text(self.base,(56,50 if prominent else 58),cfg['kicker'],small,(248,238,203) if prominent else (200,208,207))
        ImageDraw.Draw(self.base).line((56,112,WIDTH-56,112),fill=(199,213,212,64),width=1)

    def composite(self,frame,t):
        frame=Image.alpha_composite(frame,self.base)
        for i,(on,title) in enumerate(zip(self.bounds,self.titles)):
            fadein=smooth(on-.14,on+.045,t) if i else .35+.65*smooth(-.12,.36,t)
            fadeout=smooth(self.bounds[i+1]-.16,self.bounds[i+1]-.01,t) if i+1<len(self.bounds) else 0.
            alpha=fadein*(1.-fadeout)
            if alpha<=0:continue
            layer=Image.new('RGBA',(WIDTH,157))
            dy=round(33*(1.-fadein)-17*fadeout)
            col=self.colors[i-1] if i in (1,2,3) else (240,241,233)
            text(layer,(53,13+dy),title,self.heads[i],col,alpha)
            frame.alpha_composite(layer,(0,144))
        marks=Image.new('RGBA',(WIDTH,HEIGHT))
        d=ImageDraw.Draw(marks)
        for i,cue in enumerate(self.cues[:3]):
            left=77+312*i; right=left+246
            level=smooth(cue-.15,cue+.1,t)
            past=smooth(self.cues[i+1]-.12,self.cues[i+1]+.17,t)
            settled=smooth(self.cues[3]+.12,self.cues[3]+.62,t)
            opacity=.38+.62*max(level*(1-past),settled)
            d.line((left,HEIGHT-150,right,HEIGHT-150),fill=(176,195,198,57),width=2)
            if level>0:
                d.line((left,HEIGHT-150,left+round((right-left)*level),HEIGHT-150),fill=(*self.colors[i],round(228*opacity)),width=4)
            text(marks,((left+right)//2,HEIGHT-113+round((1-settled)*14)),self.labels[i],self.legends[i],(228,232,224),settled,'mt')
        return Image.alpha_composite(frame,marks).convert('RGB')

def find_ffmpeg():
    if os.environ.get('FFMPEG'):return os.environ['FFMPEG']
    if shutil.which('ffmpeg'):return shutil.which('ffmpeg')
    try:
        import imageio_ffmpeg
    except ImportError:
        raise SystemExit('请将 FFmpeg 加入 PATH，或设置 FFMPEG 的可执行文件路径。')
    return imageio_ffmpeg.get_ffmpeg_exe()

def find_font():
    path=Path('/System/Library/Fonts/PingFang.ttc')
    if path.is_file():return path
    root=Path('/System/Library/AssetsV2/com_apple_MobileAsset_Font8')
    path=next(root.rglob('PingFang.ttc'),None)
    if path is None:raise SystemExit('请用 --font 指定中文字体。')
    return path

def stop(proc):
    if proc.poll() is None:
        proc.kill()
    proc.wait()

def render(args):
    cfg=checked_input(args.config)
    pack=args.subjects
    if not pack:
        if cfg['subject_pack'] not in ('body','office'):raise ValueError('新物件包请显式传入 --subjects 文件。')
        pack=ENGINE/(cfg['subject_pack']+'.metal')
    out=args.output.resolve()
    source_files=(args.source, args.config, pack, ENGINE/'camera.metal', ENGINE/'Stage.swift', Path(__file__))
    if any(out==path.resolve() or (out.exists() and path.exists() and out.samefile(path)) for path in source_files):
        raise ValueError('输出路径与源文件相同；请为成片另取文件名。')
    combined=(ENGINE/'camera.metal').read_text().replace('/* SUBJECTS */',pack.read_text())
    typesetter=Typesetter(cfg,args.font or find_font())
    ff=[find_ffmpeg(),'-hide_banner','-loglevel','error','-y']
    frames=round(cfg['duration']*FPS)
    out.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as directory:
        work=Path(directory); stage=work/'stage'; source=work/'stage.metal'
        source.write_text(combined)
        subprocess.run([ff[0],'-version'],stdout=subprocess.DEVNULL,check=True)
        subprocess.run([*ff,'-ss',str(cfg['source_in']),'-i',args.source,'-map','0:a:0','-t',str(frames/FPS),
                        '-ar','48000','-ac','2','-c:a','pcm_s16le',work/'speech.wav'],check=True)
        with wave.open(str(work/'speech.wav'),'rb') as wav:
            if abs(wav.getnframes()/wav.getframerate()-frames/FPS)>.025:
                raise ValueError('原音频未完整覆盖所选时段。')
        subprocess.run(['swiftc','-O',ENGINE/'Stage.swift','-o',stage],check=True)
        with ExitStack() as stack:
            gpu=subprocess.Popen([stage,args.config,source,str(WIDTH),str(HEIGHT),str(frames),str(FPS),'1'],stdout=subprocess.PIPE)
            stack.callback(stop,gpu)
            encode=subprocess.Popen([*ff,'-f','rawvideo','-pixel_format','rgb24','-video_size',f'{WIDTH}x{HEIGHT}','-framerate',str(FPS),
                '-i','pipe:0','-i',work/'speech.wav','-map','0:v','-map','1:a',
                '-vf','scale=in_range=pc:out_range=tv:out_color_matrix=bt709','-c:v','libx264','-preset','veryfast','-crf','16',
                '-pix_fmt','yuv420p','-colorspace','bt709','-color_trc','bt709','-color_primaries','bt709','-threads','4',
                '-c:a','aac','-b:a','224k','-movflags','+faststart',work/'clip.mp4'],stdin=subprocess.PIPE)
            stack.callback(stop,encode)
            for n in range(frames):
                data=gpu.stdout.read(WIDTH*HEIGHT*4)
                if len(data)!=WIDTH*HEIGHT*4:raise RuntimeError(f'渲染中断，第 {n} 帧。')
                frame=Image.frombytes('RGBA',(WIDTH,HEIGHT),data)
                encode.stdin.write(typesetter.composite(frame,n/FPS).tobytes())
            encode.stdin.close()
            if gpu.wait() or encode.wait():raise RuntimeError('视频未能完整编码。')
        os.replace(work/'clip.mp4',out)
    print(out)

if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--config',required=True,type=Path)
    ap.add_argument('--source',required=True,type=Path,help='含原音轨的音视频')
    ap.add_argument('--output',required=True,type=Path)
    ap.add_argument('--font',type=Path)
    ap.add_argument('--subjects',type=Path,help='自制的可选替换物件包')
    render(ap.parse_args())
