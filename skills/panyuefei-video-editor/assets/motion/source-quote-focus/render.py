"""Render a photographed or rasterized page into a timed editorial insert."""
import argparse
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import wave

from PIL import Image, ImageDraw, ImageFont, ImageOps


W, H, FPS = 1020, 1128, 25
BOX = (32, 157, 988, 953)
VW, VH = BOX[2] - BOX[0], BOX[3] - BOX[1]
BACKGROUND = (20, 29, 30)
MAT = (49, 58, 57)
PAPER = (255, 255, 255)


def smooth(start, end, t):
    u = min(1., max(0., (t - start) / (end - start)))
    return u * u * u * (u * (u * 6 - 15) + 10)


def check(c):
    if c['template'] != 'source-quote-focus@1.0.0':
        raise ValueError('请使用与此工程一致的模板版本')
    for field in ('title', 'source', 'note', 'quote'):
        if not isinstance(c[field], str) or not c[field].strip():
            raise ValueError(field)
    marks = [c[key] for key in ('move_at', 'arrive_at', 'mark_at', 'marked_at', 'duration')]
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in marks):
        raise ValueError('时码必须是有限秒数')
    if not 0 <= marks[0] < marks[1] <= marks[2] < marks[3] < marks[4]:
        raise ValueError('检查原页停留、推进、落标、停读的顺序')
    if abs(FPS*c['duration']-round(FPS*c['duration'])) > 0.001:
        raise ValueError('时长须按实际视频帧对齐')
    l,t,r,b=c['quote_box']
    if not (0 <= l < r <= 1 and 0 <= t < b <= 1 and 0 < c['end_width'] <= 1):
        raise ValueError('选区坐标和最终取景宽度使用原页的比例')
    if not 0 <= c['focus_pos'][0] <= 1 or not 0 <= c['focus_pos'][1] <= 1:
        raise ValueError('目标在视窗内的位置应在 0 至 1 之间')
    if len(c['ink']) != 3 or any(type(v) is not int or not 0<=v<=255 for v in c['ink']):
        raise ValueError('强调色应为三个 RGB 分量')


def font_path(specified):
    if specified:
        return specified
    system = Path('/System/Library/Fonts/PingFang.ttc')
    if system.is_file():
        return system
    found = next(Path('/System/Library/AssetsV2/com_apple_MobileAsset_Font8').rglob('PingFang.ttc'), None)
    if not found:
        raise ValueError('请用 --font 指定中文字体')
    return found


def typeface(path, text, size, weight):
    while size >= 28:
        index = (11 if weight else 3) if path.name.lower() == 'pingfang.ttc' else 0
        font = ImageFont.truetype(str(path), size, index=index)
        if font.getlength(text) < W - 84:
            return font
        size -= 2
    raise ValueError('中文太长，无法在手机内容窗保持可读：' + text)


class Scene:
    def __init__(self, page, c, font):
        self.page, self.c = page, c
        self.base = Image.new('RGB', (W, H), BACKGROUND)
        draw = ImageDraw.Draw(self.base)
        draw.text((38, 24), c['title'], font=typeface(font,c['title'],51,True), fill=(246,246,234),anchor='lt')
        draw.text((40, 97), c['source'], font=typeface(font,c['source'],32,False), fill=(207,214,204),anchor='lt')
        draw.line((32,142,988,142),fill=(106,119,115),width=1)
        self.note_face = typeface(font,c['note'],47,True)
        iw, ih = page.size
        self.first = min((VW-50)/iw,(VH-38)/ih)
        self.last = VW/(iw*c['end_width'])
        l,t,r,b=c['quote_box']
        self.rect = (l*iw,t*ih,r*iw,b*ih)
        self.start_xy=((VW-iw*self.first)/2,(VH-ih*self.first)/2)
        x,y=c['focus_pos']
        # Center the real glyphs on the chosen fixation point, keeping the full marked line inside.
        self.end_xy=(x*VW-(l+r)*iw*self.last/2, y*VH-(t+b)*ih*self.last/2)
        for a,b,shift,limit in ((self.rect[0],self.rect[2],self.end_xy[0],VW),
                                (self.rect[1],self.rect[3],self.end_xy[1],VH)):
            if shift+a*self.last < 0 or shift+b*self.last > limit:
                raise ValueError('最终视窗会裁掉选区，请调整 end_width 或 focus_pos')

    def frame(self, t):
        c=self.c
        u=smooth(c['move_at'],c['arrive_at'],t)
        s=self.first+(self.last-self.first)*u
        dx=self.start_xy[0]+(self.end_xy[0]-self.start_xy[0])*u
        dy=self.start_xy[1]+(self.end_xy[1]-self.start_xy[1])*u
        view=self.page.transform((VW,VH),Image.Transform.AFFINE,(1/s,0,-dx/s,0,1/s,-dy/s),
                                 resample=Image.Resampling.BICUBIC,fillcolor=MAT)
        wipe=smooth(c['mark_at'],c['marked_at'],t)
        if wipe > 0:
            l,top,r,b=self.rect
            rect=(max(0,int(dx+s*l)), max(0,int(dy+s*top)),
                  min(VW,round(dx+s*(l+(r-l)*wipe))), min(VH,round(dy+s*b)))
            if rect[0]<rect[2] and rect[1]<rect[3]:
                raw=view.crop(rect)
                # Multiplying accent into the paper preserves all ink and antialiasing.
                colored=raw.point([round(n*val/255) for val in c['ink'] for n in range(256)])
                view.paste(colored,rect[:2])
        canvas=self.base.copy()
        canvas.paste(view,BOX[:2])
        d=ImageDraw.Draw(canvas)
        d.rectangle(BOX,outline=(103,116,109),width=1)
        alpha=smooth(c['mark_at'],c['marked_at'],t)
        if alpha:
            col=tuple(round(a+(b-a)*alpha) for a,b in zip(BACKGROUND,(245,244,230)))
            d.text((40,1008+round(10*(1-alpha))),c['note'],font=self.note_face,fill=col,anchor='lt')
        return canvas


def ffmpeg():
    exe=os.getenv('FFMPEG') or shutil.which('ffmpeg')
    if exe:
        return exe
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def render(args):
    c=json.loads(args.config.read_text())
    check(c)
    protected = [args.config, args.page] + ([args.audio] if args.audio else [])
    out=args.output.resolve()
    if any(p.resolve()==out or (out.exists() and os.path.samefile(out,p)) for p in protected):
        raise ValueError('输出会覆盖输入')
    with Image.open(args.page) as src:
        page=ImageOps.exif_transpose(src).convert('RGB')
    scene=Scene(page,c,font_path(args.font))
    out.parent.mkdir(parents=True,exist_ok=True)
    ff=[ffmpeg(),'-hide_banner','-loglevel','error','-y']
    with tempfile.TemporaryDirectory(dir=out.parent) as temp:
        tmp=Path(temp)
        audio=[]
        if args.audio:
            start=c.get('audio_in',0)
            if not math.isfinite(start) or start<0:
                raise ValueError('原声入点不正确')
            track=tmp/'voice.wav'
            subprocess.run(ff+['-ss',str(start),'-i',args.audio,'-map','0:a:0','-t',str(c['duration']),
                               '-ar','48000','-ac','2','-c:a','pcm_s16le',track],check=True)
            with wave.open(str(track),'rb') as wav:
                if abs(wav.getnframes()/wav.getframerate()-c['duration'])>0.025:
                    raise ValueError('原声时长不足')
            audio=['-i',track,'-map','0:v','-map','1:a','-c:a','aac','-b:a','192k']
        proc=subprocess.Popen(ff+['-f','rawvideo','-pixel_format','rgb24','-video_size',f'{W}x{H}',
                               '-framerate',str(FPS),'-i','pipe:0',*audio,'-vf','scale=in_range=pc:out_range=tv:out_color_matrix=bt709',
                               '-c:v','libx264','-crf','16','-preset','veryfast','-pix_fmt','yuv420p',
                               '-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709','-movflags','+faststart',tmp/'out.mp4'],stdin=subprocess.PIPE)
        try:
            for n in range(round(FPS*c['duration'])):
                proc.stdin.write(scene.frame(n/FPS).tobytes())
            proc.stdin.close()
            if proc.wait():
                raise RuntimeError('视频编码失败')
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
        os.replace(tmp/'out.mp4',out)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    for key in ('config','page','output'):
        parser.add_argument('--'+key,type=Path,required=True)
    parser.add_argument('--font',type=Path)
    group=parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--audio',type=Path)
    group.add_argument('--silent',action='store_true')
    render(parser.parse_args())
