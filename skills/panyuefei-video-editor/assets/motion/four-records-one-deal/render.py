#!/usr/bin/env python3
"""Render four field names and one shared referent. Pixel positions use the paper tabletop."""
import argparse
from functools import lru_cache
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).resolve().parent
WORLD = (1536, 1280)
SIZE = (608, 516)
CENTER = (768, 639)
CARD = (498, 294)
PLACES = [(444, 341, 2.4), (1092, 338, -2.3), (1092, 931, 2.5), (444, 933, -2.8)]
INK = (34, 48, 42)
RUST = (166, 62, 34)
PALE = (245, 238, 211)
RESAMPLE = Image.Resampling


def smooth(x):
    x = min(1., max(0., x))
    return x * x * x * (10 + x * (-15 + 6 * x))


def phase(t, a, b):
    return smooth((t-a) / max(0.001, b-a))


@lru_cache(maxsize=1)
def chinese_font():
    search = [os.getenv("PANTAN_FONT"), "/System/Library/Fonts/PingFang.ttc"]
    for file in search:
        if file and Path(file).is_file():
            return file
    asset = Path("/System/Library/AssetsV2")
    if asset.exists():
        result = next(asset.rglob("PingFang.ttc"), None)
        if result:
            return str(result)
    raise SystemExit("Set PANTAN_FONT to a Chinese font file.")


@lru_cache(maxsize=100)
def font(px, strong=False, mono=False):
    menlo = "/System/Library/Fonts/Menlo.ttc"
    name = menlo if mono and Path(menlo).is_file() else chinese_font()
    index = (11 if strong else 7) if "PingFang" in name else 0
    return ImageFont.truetype(name, px, index=index)


def fitting(text, px, max_width):
    while px > 14 and font(px, True).getlength(text) > max_width:
        px -= 1
    return font(px, True)


def surface(size, base, seed, table=False):
    w, h = size
    rng = np.random.default_rng(seed)
    yy, xx = np.ogrid[:h, :w]
    if table:
        lamp = 6 * np.cos((xx + yy * .25) / w * np.pi) - 12 * ((xx / w-.43)**2 + (yy / h-.36)**2)
        grain = rng.normal(0, 2.2, (h,w)) + rng.normal(0,.65,(1,w)) + rng.normal(0,.5,(h,1))
        grain += .8*np.sin(.58*(xx+yy)) + .6*np.sin(.36*(xx-yy))
    else:
        lamp = 8 - 7 * xx/w - 7 * yy/h + 1.6 * np.sin(xx/60 + yy/125)
        grain = rng.normal(0,1.9,(h,w)) + rng.normal(0,.42,(h,1))
    v = (grain + lamp)[:,:,None]
    return Image.fromarray(np.uint8(np.clip(np.array(base) + v, 0, 255)))


def shadow(canvas, mask, at, amount, blur, delta):
    shade = Image.new("L", canvas.size, 0)
    shade.paste(mask, (int(at[0]+delta[0]), int(at[1]+delta[1])))
    shade = shade.filter(ImageFilter.GaussianBlur(blur)).point(lambda x: x*amount/255)
    canvas.paste((10,17,14), mask=shade)


def rotated_paste(canvas, image, center, angle, cast=True):
    cut = image.rotate(angle, resample=RESAMPLE.BICUBIC, expand=True)
    at = (round(center[0]-cut.width/2), round(center[1]-cut.height/2))
    mask = cut.getchannel("A")
    if cast:
        shadow(canvas,mask,at,125,17,(11,19))
        shadow(canvas,mask,at,145,3,(3,5))
    canvas.paste(cut,at,mask)


def paper_shape(i):
    w,h=CARD;mask=Image.new("L",CARD);pen=ImageDraw.Draw(mask)
    if i == 2:
        pen.polygon([(0,0),(w,0),(w,h-7)] + [(x,h-9 if x%20==0 else h-2) for x in range(w-8,0,-10)] + [(0,h-8)],fill=255)
    else:
        pen.rounded_rectangle((0,0,w-1,h-1),radius=5,fill=255)
    if i == 1:
        for y in (46,106,166,226):
            pen.ellipse((9,y-5,19,y+5),fill=0)
    return mask


def cardboard(seed, source, field, i):
    w,h=CARD
    shades=[(224,211,174),(217,225,206),(235,218,205),(211,224,224)]
    img=surface(CARD,shades[i],seed+i).convert("RGBA"); pen=ImageDraw.Draw(img)
    muted=[(130,120,93),(121,140,120),(159,132,124),(113,139,140)][i]
    pale=[(201,186,149),(177,196,173),(209,182,165),(168,191,191)][i]
    accent=[(114,84,40),(49,91,78),(158,72,50),(65,97,105)][i]
    # Margins, ledger rules and filing details differ by real document type.
    left=42
    pen.line((left,36,w-31,36),fill=accent,width=3)
    pen.text((left,51),source,font=fitting(source,35,340),fill=INK,anchor="lt")
    pen.text((w-33,55),f"{i+1:02d}",font=font(26,mono=True),fill=accent,anchor="rt")
    pen.line((left,101,w-32,101),fill=accent,width=2)
    pen.line((left,106,w-32,106),fill=pale,width=1)
    face=fitting(field,66,415)
    pen.text((left,131),field,font=face,fill=INK,anchor="lt",stroke_width=0)
    pen.line((left,211,w-31,211),fill=pale,width=2)
    for y in (236,260,280):
        pen.line((left,y,w-31,y),fill=muted,width=1)
    if i in (0,3):
        for x in (205,317,411):
            pen.line((x,213,x,280),fill=pale,width=1)
    if i==0:
        pen.rectangle((0,2,12,h-3), fill=(133,92,51))
        pen.line((15,3,15,h-3),fill=(159,120,77),width=1)
    elif i==1:
        pen.line((29,12,29,h-12),fill=pale,width=2)
    elif i==2:
        for x in range(3,w,9):pen.line((x,13,x+4,13),fill=muted,width=1)
        pen.rectangle((w-85,234,w-42,264),outline=accent,width=2)
        pen.rectangle((w-80,239,w-47,259),outline=accent,width=1)
    else:
        for k in range(2,19,4):pen.line((w-20+k,0,w-33+k,22),fill=(123,151,156),width=1)
    pen.line((1,1,w-3,1),fill=(255,248,221),width=2)
    img.putalpha(paper_shape(i))
    return img, face.getlength(field)


def point_on_card(i,x,y):
    cx,cy,ang=PLACES[i];a=math.radians(ang)
    dx=x-CARD[0]/2;dy=y-CARD[1]/2
    return (cx+dx*math.cos(a)+dy*math.sin(a),cy-dx*math.sin(a)+dy*math.cos(a))


def route_between(i):
    cx,cy,_=PLACES[i]
    above=i<2
    edge=point_on_card(i,300 if i in (0,3) else 190,288 if above else 5)
    ex,ey=edge; nx=CENTER[0]+(-140 if i in (0,3) else 140)
    ny=CENTER[1]+(-49 if above else 47)
    pts=[]
    for j in range(65):
        t=j/64;u=1-t
        pts.append((u*u*u*ex+3*u*u*t*ex+3*u*t*t*nx+t*t*t*nx,
                    u*u*u*ey+3*u*u*t*(ey+(47 if above else -47))+3*u*t*t*(ny+(-54 if above else 54))+t*t*t*ny))
    return pts


def board(cfg):
    img=surface(WORLD, (55,68,60),cfg["seed"],True);pen=ImageDraw.Draw(img)
    # A working mat stays in world space during every camera move.
    for x in range(6,WORLD[0],46):
        for y in range(8,WORLD[1],46):
            pen.point((x,y),fill=(107,114,97))
    points=[route_between(i) for i in range(4)]
    for path in points:
        pen.line(path,fill=(37,49,44),width=8)
        pen.line(path,fill=(92,99,82),width=2)
    widths=[]
    for i,(cx,cy,ang) in enumerate(PLACES):
        content,width=cardboard(cfg["seed"],cfg["records"][i]["source"],cfg["records"][i]["field"],i);widths.append(width)
        # Shadows from paper stacks give depth without obscuring the live print.
        if i!=2:
            leaf=surface(CARD,(187,178,150),cfg["seed"]+i+22).convert("RGBA")
            leaf.putalpha(paper_shape(i))
            rotated_paste(img,leaf,(cx+2,cy+5),ang-1.8)
        rotated_paste(img,content,(cx,cy),ang)
    # Folded index slip at the one common filing point.
    slip=surface((470,109),(199,164,111),cfg["seed"]+20).convert("RGBA"); shape=Image.new("L",slip.size)
    d=ImageDraw.Draw(shape);d.polygon([(0,13),(23,13),(36,0),(147,0),(162,13),(469,13),(469,108),(0,108)],fill=255)
    slip.putalpha(shape)
    d=ImageDraw.Draw(slip);d.line((5,20,464,20),fill=(229,197,147),width=2)
    for x in (22,447):
        d.ellipse((x-4,56,x+4,64),fill=(95,75,53));d.arc((x-4,55,x+5,65),0,160,fill=(241,211,161),width=2)
    rotated_paste(img,slip,CENTER,0)
    return img,widths,points


def render(cfg,t,prepared):
    base,widths,paths=prepared; records=cfg["records"]; all_at=cfg["pullback"];world=base.copy();d=ImageDraw.Draw(world)
    # Each document is underlined on its real spoken cue. Earlier highlights stay registered.
    for i,r in enumerate(records):
        p=phase(t,r["speak"]-.04,r["speak"]+.30)
        if p:
            a=point_on_card(i,43,201)
            b=point_on_card(i,43+widths[i]*p,201.9)
            d.line([a,b],fill=RUST,width=5)
        if i==3:
            start=all_at[0]
        else:
            start=r["speak"]+.34
        link=phase(t,start,start+.64)
        if link:
            count=max(2,int(1+link*(len(paths[i])-1)))
            d.line(paths[i][:count],fill=(217,153,88),width=6)
            d.line(paths[i][:count],fill=(245,199,129),width=2)
            for x,y in [paths[i][0],paths[i][count-1]]:
                d.ellipse((x-4,y-4,x+4,y+4),fill=(240,192,126))
    stamp=phase(t,all_at[0]+.12,all_at[1]-.10)
    if stamp:
        # Ink rolls left to right onto the shared physical label and remains at rest.
        label=Image.new("RGBA",(390,74));ld=ImageDraw.Draw(label)
        face=fitting(cfg["center"],54,357);ld.text((195,37),cfg["center"],font=face,fill=(91,45,27),anchor="mm")
        label=label.crop((0,0,max(1,round(label.width*stamp)),label.height))
        world.paste(label,(CENTER[0]-195,CENTER[1]-30),label)
    # Camera glides between neighboring sheets, drifts over the current field, then reveals the whole file.
    def view(i):
        cx,cy,_=PLACES[i]
        return np.array([cx,cy+5, .921])
    pose=view(0)
    for i in range(1,4):
        arrive=records[i]["focus"];depart=max(records[i-1]["speak"]+.48,arrive-.94)
        p=phase(t,depart,arrive)
        pose=(1-p)*pose+p*view(i)
        pose[2]-=math.sin(p*math.pi)**2*.086
    p=phase(t,*all_at)
    pose=(1-p)*pose+p*np.array([CENTER[0],CENTER[1],.4375])
    drift=1-p;cx,cy,scale=pose;cx+=2.5*math.sin(t*.94)*drift;cy+=3.2*math.sin(t*.77)*drift;scale+=.0065*math.cos(t*.73)*drift
    inv=1/scale
    return world.transform(SIZE,Image.Transform.AFFINE,(inv,0,cx-SIZE[0]*inv/2,0,inv,cy-SIZE[1]*inv/2),resample=RESAMPLE.BICUBIC)


def ffmpeg():
    path=os.getenv("FFMPEG") or shutil.which("ffmpeg")
    if path: return path
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        cache = Path.home()/".cache/uv/archive-v0"
        bin_path = next(cache.glob("*/imageio_ffmpeg/binaries/ffmpeg-macos-*"),None)
        if bin_path: return str(bin_path)
        raise SystemExit("Install FFmpeg or set FFMPEG to its executable.")


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("config",type=Path)
    p.add_argument("output",type=Path)
    p.add_argument("--frames",type=float,nargs="+",help="Contact sheet for selected times instead of MP4")
    args=p.parse_args();cfg=json.loads(args.config.read_text());r=cfg["records"];duration=cfg["duration"];fps=cfg["fps"]
    if len(r)!=4 or not all(len(x["source"]) and len(x["field"]) and 0<=x["focus"]<=x["speak"]<duration for x in r) or not all(r[i]["speak"]<r[i+1]["focus"] for i in range(3)) or not cfg["center"] or not (r[-1]["focus"]<=cfg["pullback"][0]<cfg["pullback"][1]<duration):
        raise ValueError("Supply four ordered field names, their sync times, and a final pullback within the clip.")
    prepared=board(cfg);args.output.parent.mkdir(exist_ok=True,parents=True)
    if args.frames:
        w,h=SIZE;n=len(args.frames);sheet=Image.new("RGB",(w*n,h))
        for i,t in enumerate(args.frames):sheet.paste(render(cfg,t,prepared),(i*w,0))
        sheet.save(args.output);return
    with tempfile.TemporaryDirectory(dir=args.output.parent) as tmp:
        part=Path(tmp)/"movie.mp4"
        proc=subprocess.Popen([ffmpeg(),"-v","error","-nostdin","-y","-f","rawvideo","-pix_fmt","rgb24","-s",f"{SIZE[0]}x{SIZE[1]}","-r",str(fps),"-i","pipe:0","-an","-c:v","libx264","-preset","veryfast","-crf","17","-pix_fmt","yuv420p","-movflags","+faststart",str(part)],stdin=subprocess.PIPE)
        try:
            for j in range(round(fps*duration)):proc.stdin.write(render(cfg,j/fps,prepared).tobytes())
        finally:
            proc.stdin.close();status=proc.wait()
        if status: raise SystemExit(status)
        os.replace(part,args.output)


if __name__=="__main__":
    main()
