"""Render one independent PanTan host composition from local footage and timed cues."""
import argparse, math, os, sys, json, shutil, tempfile, subprocess as sp, glob, hashlib
from pathlib import Path
from functools import lru_cache
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageOps, ImageColor
W,H=920,768
SIZE=W,H
R=Image.Resampling.LANCZOS
IDS=('host-metric','behind-title','host-list','gesture-words','phone-popout','ui-spotlight','host-causal','entry-summary')
def ffmpeg():
    x=os.getenv('FFMPEG') or shutil.which('ffmpeg')
    if not x:
        import imageio_ffmpeg
        x=imageio_ffmpeg.get_ffmpeg_exe()
    return [x,'-v','error','-nostdin','-y']
def clamp(v):return min(1,max(0,v))
def ramp(t,a,b):
    u=clamp((t-a)/(b-a));return u*u*u*(10+u*(6*u-15))
def come(t,a,d=.39):
    u=clamp((t-a)/d);return 1-(1-u)**4
def spring(t,a,d=.49):
    u=clamp((t-a)/d);return 1-(1-u)**3*math.cos(u*4.8)
def mix(a,b,p):return a+(b-a)*p
def rgb(c):return ImageColor.getrgb(c) if isinstance(c,str) else tuple(c[:3])
def solid(size,c=None):return Image.new('RGBA',tuple(map(round,size)),c)
def scale(im,w,h=None):
    sz=max(1,round(w)),max(1,round(h if h else w*im.height/im.width))
    return im if im.size==sz else im.resize(sz,R)
def put(bg,im,x,y,a=1):
    if a<=0:return
    alpha=im.getchannel('A') if im.mode=='RGBA' else None
    if a<.999:
        alpha=alpha.point(lambda k:round(k*a)) if alpha is not None else Image.new('L',im.size,round(255*a))
    bg.paste(im,(round(x),round(y)),alpha)
def center(bg,im,x,y,a=1):put(bg,im,x-im.width*.5,y-im.height*.5,a)
def rot(im,degrees):
    return im.rotate(degrees,Image.Resampling.BICUBIC,expand=True)
@lru_cache(96)
def curve(w,h,r):
    mask=Image.new('L',(w*2,h*2));ImageDraw.Draw(mask).rounded_rectangle((0,0,w*2-1,h*2-1),r*2,fill=255)
    return mask.resize((w,h),R)
def rounded(im,r):
    x=im.convert('RGBA');x.putalpha(curve(*x.size,round(r)));return x
def card(w,h,r,c):return rounded(solid((w,h),c),r)
def shadow(bg,im,x,y,alpha=.38,dy=12,blur=16):
    pad=blur*2;alpha0=ImageOps.expand(im.getchannel('A'),pad).filter(ImageFilter.GaussianBlur(blur))
    under=solid(alpha0.size,'#040b13');under.putalpha(alpha0)
    center(bg,under,x,y+dy,alpha)
@lru_cache(100)
def font(kind,n):
    cn=glob.glob('/System/Library/AssetsV2/com_apple_MobileAsset_Font*/*/AssetData/PingFang.ttc')
    prefs={'en':('/System/Library/Fonts/Avenir Next Condensed.ttc',8),
           'num':('/System/Library/Fonts/Avenir Next.ttc',8),
           'big':('/System/Library/Fonts/Supplemental/Impact.ttf',0),
           'cn':(cn[0],11) if cn else ('/System/Library/Fonts/STHeiti Medium.ttc',0)}
    path,idx=prefs[kind]
    if cfg.get('fonts',{}).get(kind):path,idx=cfg['fonts'][kind],0
    if not Path(path).is_file():
        raise ValueError('请用 fonts 指定本机字体文件 '+kind)
    return ImageFont.truetype(path,n,index=idx)
@lru_cache(180)
def ink(s,n,c='#ffffff',kind='cn',stroke=0,edge=None):
    f=font(kind,n*2);sw=int(2*stroke);x,y,r,b=f.getbbox(s,stroke_width=sw)
    if r<=x:raise ValueError('空字形')
    im=solid((r-x+8,b-y+8));ImageDraw.Draw(im).text((4-x,4-y),s,font=f,fill=c,stroke_width=sw,stroke_fill=edge or c)
    return scale(im,im.width/2)
def word(s,n,lim,c='#ffffff',kind='cn',stroke=0):
    im=ink(s,n,c,kind,stroke)
    if im.width>lim:
        if im.width>lim*2.05:raise ValueError('字数过多，请精简或重新排版：'+s)
        im=scale(im,lim)
    return im
def window(im,wh=SIZE,cx=.5,cy=.5,zoom=1):
    w,h=wh;k=min(im.width/w,im.height/h)/max(1,zoom);x=max(0,min(im.width-w*k,cx*im.width-w*k/2));y=max(0,min(im.height-h*k,cy*im.height-h*k/2))
    return im.resize((round(w),round(h)),Image.Resampling.BICUBIC,box=(x,y,min(im.width,x+w*k),min(im.height,y+h*k)))
def soft(im):
    return im.resize((86,72)).filter(ImageFilter.GaussianBlur(5)).resize(SIZE,Image.Resampling.BILINEAR)
@lru_cache(10)
def fadepanel(c,top,span):
    panel=solid(SIZE,c);a=np.clip((np.arange(H)-top)/span,0,1);panel.putalpha(Image.fromarray(np.uint8(a[:,None]*255)).resize(SIZE));return panel
@lru_cache(6)
def atmosphere(tint):
    y,x=np.mgrid[0:H,0:W];d=((x-435)/660)**2+((y-286)/585)**2
    a=(1-np.clip(d,0,1))[:,:,None];arr=np.array((11,17,22) if tint=='dark' else (201,219,207))+(np.array((48,64,72) if tint=='dark' else (244,248,239))-np.array((11,17,22) if tint=='dark' else (201,219,207)))*a
    arr+=np.random.default_rng(707).normal(0,1.65,(H,W,1))
    return Image.fromarray(np.uint8(arr.clip(0,255)))
def check(c):
    k=c['id'];num=IDS.index(k)
    if c.get('version')!='1.0.0' or c.get('fps',25) not in (24,25,30,50,60):raise ValueError('版本或帧率不支持')
    ts=c['beats'];ds=c['duration'];n=(2,1,3,3,1,2,4,5)[num]
    if not 1<=ds<=90 or len(ts)!=n or not all(0<=a<b for a,b in zip(ts,ts[1:]+[ds])) or ds-ts[-1]<.35:raise ValueError('节拍必须依次递增并在片内留出停读时间')
    for key in ('start','screen_start'):
        if c.get(key,0)<0:raise ValueError(key)
    if num in (2,3,6,7) and len(c['labels'])!=(4 if num in (6,7) else 3):raise ValueError('列举项数不符')
    if num in (4,5):
        l,t,r,b=c['roi']
        if not (0<=l<r<=1 and 0<=t<b<=1):raise ValueError('请核对目标矩形')
    if num==3 and len(c['positions'])!=3:raise ValueError('需要三个关键词位置')
    if num==7 and len(c['icons'])!=4:raise ValueError('入口需匹配四个图标')
    if num==5 and c.get('purpose')!='guide':raise ValueError('本模板只能指路，不能当作实测结果')
    if num==0 and not c.get('metric_source','').strip():raise ValueError('数字需注明统计来源')
    if not c.get('source') and (num in (0,1,2,3,6) or c.get('audio',True)):raise ValueError('请提供本期原素材')
def stream(path,start,n,speed=1,screen=False):
    if Path(path).suffix.lower() in ('.png','.jpg','.jpeg','.webp'):
        still=ImageOps.exif_transpose(Image.open(path)).convert('RGB')
        for i in range(n):yield still
        return
    w,h=(540,1174) if screen else (1552,874)
    vf=f'fps={fps/speed},scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}'
    p=sp.Popen(ffmpeg()+['-ss',str(start),'-i',str(path),'-an','-vf',vf,'-frames:v',str(n),'-f','rawvideo','-pix_fmt','rgb24','-'],stdout=sp.PIPE)
    try:
        for i in range(n):
            buf=p.stdout.read(w*h*3)
            if len(buf)!=w*h*3:raise ValueError(f'{path.name} 可用时长不足，第 {i+1} 帧缺失')
            yield Image.frombytes('RGB',(w,h),buf)
    finally:
        p.stdout.close()
        if p.poll() is None:p.terminate()
        p.wait()
def padphone(im,w):
    h=round(w*im.height/im.width);body=card(w+16,h+16,round(w*.117),'#aaaeb3')
    body.paste(rounded(solid((w+12,h+12),'#121319'),round(w*.113)),(2,2),curve(w+12,h+12,round(w*.113)))
    body.paste(im.resize((w,h),R),(8,8),curve(w,h,round(w*.097)));return body
def anchor(im,z=1):
    return window(im,SIZE,cfg.get('center',.5),.5,z*cfg.get('zoom',1.0))
def metric(im,screen,t):
    a,b=beats;p=ramp(t,a,a+.52);v=come(t,b,.44);bg=anchor(im,1.05+.03*t/dur)
    # Keep the original hand in the moving crop as it makes room for the phone.
    bg=window(im,SIZE,cfg.get('center',.5)-.1*p,.5,(1.05+.03*t/dur)*cfg.get('zoom',1))
    if p>0:
        fr=padphone(redact(screen),309);xx=mix(-172,169,p)
        shadow(bg,fr,xx,389,.56,0);center(bg,fr,xx,389)
    if p:
        label=word(cfg['context'],36,445,'#faf8ec','cn',1)
        badge=card(label.width+58,66,14,'#101517');ImageDraw.Draw(badge).ellipse((16,27,29,40),fill=accent)
        center(badge,label,badge.width/2+10,33);center(bg,badge,626,69+18*(1-p),p)
    if v:
        put(bg,fadepanel('#050915',454,318),0,0,v*.9)
        x=627;yy=632+40*(1-v);m=word(cfg['value'],128,415,accent,'num')
        label=word(cfg['caption'],39,400,'#fff','cn',1)
        center(bg,label,x,yy-84,v)
        center(bg,scale(m,m.width*(.88+.12*spring(t,b))),x,yy+3,v)
        context=word(cfg['scope'],25,480,'#f7f7f7','cn')
        center(bg,context,x,yy+79,v)
    return bg
def behind(im,mask,t):
    f=anchor(im);start=beats[0];p=come(t,start,.55);title=cfg['title']
    if len(title)>14:raise ValueError('请用短标题')
    if not p:return f
    bg=Image.blend(f,Image.new('RGB',SIZE,'#020b15'),.31*p)
    kind='big' if title.isascii() else 'cn'
    full=ink(title,200,'#ffffff',kind,0 if kind=='big' else 6)
    ww=min(866,round(full.width*208/full.height));hh=min(214,round(full.height*866/full.width))
    full=scale(full,ww,hh)
    h=full.height;u=np.arange(h)[:,None]/h
    sheen=np.array([254,255,250])+(np.array([155,176,186])-np.array([254,255,250]))*(u**1.8)
    layer=Image.fromarray(np.uint8(sheen)[:,None,:].repeat(full.width,axis=1))
    layer.putalpha(full.getchannel('A'))
    y=cfg.get('title_y',.172)*H
    ww=ww*(.91+.09*spring(t,start,.66)+.017*t/dur)
    a=scale(layer,ww,h*(.55+.45*p))
    center(bg,a,460,y-85*(1-p),p)
    # This composite is behind the Vision matte, not a drawn silhouette.
    m=mask.filter(ImageFilter.GaussianBlur(1.25))
    return Image.composite(f,bg,m)
def shrink(im,t):
    p=ramp(t,0,.49);z=.78+.22*(1-p)
    live=anchor(im,1.04+.04*t/dur);bg=Image.blend(soft(live),atmosphere('dark'),.57)
    sw=round(W*z);sh=round(H*z);top=mix(H/2,322,p)
    block=rounded(scale(live,sw,sh),round(36*p))
    if p:shadow(bg,block,460,top,.36,13,19)
    center(bg,block,460,top)
    for j,(s,a) in enumerate(zip(cfg['labels'],beats)):
        v=come(t,a,.34);q=spring(t,a,.48)
        if not v:continue
        x=185+j*275
        fill=accent if j==2 else '#fafbf5'
        tile=card(242,101,18,fill)
        center(tile,word(s,54,195,'#121918','cn',.5),121,51)
        tile=scale(tile,242*(.8+.2*q),101*(.71+.29*q))
        y=681+87*(1-q);shadow(bg,tile,x,y,.3,6,10);center(bg,tile,x,y,v)
    return bg
def stroke(im,xy,length,alpha=1,col=None):
    x,y=xy;d=ImageDraw.Draw(im);r=round(length*alpha)
    if r>0:d.polygon([(x,y+4),(x+r*.72,y-3),(x+r,y+1),(x+r-6,y+8),(x+4,y+15)],fill=col or accent)
def labels(im,t):
    bg=anchor(im,1.02+.06*ramp(t,0,dur));protect=cfg.get('protected',[])
    for j,(s,a,loc) in enumerate(zip(cfg['labels'],beats,cfg['positions'])):
        p=come(t,a,.3);q=spring(t,a,.45)
        if not p:continue
        x,y,tilt=loc;x*=W;y*=H
        lim=round(min(x,W-x)*2-36)
        fg=word(s,73 if j!=2 else 60,lim-24,'#fff' if j<2 else accent,'cn',1)
        tile=solid((fg.width+32,fg.height+37))
        # The underprint follows the spoken word, no opaque blanket over the face.
        black=solid(fg.size,'#11151b');black.putalpha(fg.getchannel('A').filter(ImageFilter.MaxFilter(9)))
        tile.alpha_composite(black,(17,11));tile.alpha_composite(fg,(15,7))
        stroke(tile,(13,fg.height+15),fg.width,come(t,a+.1,.28),accent if j!=2 else '#f7f9ff')
        for x0,y0,x1,y1 in protect:
            if x+tile.width/2>W*x0 and x-tile.width/2<W*x1 and y+tile.height/2>H*y0 and y-tile.height/2<H*y1:raise ValueError('文字与本镜保护区相交，请重选锚点')
        tile=rot(scale(tile,tile.width*(.75+.25*q)),tilt+(q-1)*9)
        shadow(bg,tile,x,y,.45,5,7);center(bg,tile,x,y+45*(1-q),p)
    return bg
def region(s):
    l,t,r,b=cfg['roi'];return s.crop((round(l*s.width),round(t*s.height),round(r*s.width),round(b*s.height)))
def redact(s):
    s=s.copy()
    for l,t,r,b in cfg.get('redact',[]):
        rect=(int(l*s.width),int(t*s.height),int(r*s.width),int(b*s.height))
        s.paste(s.crop(rect).filter(ImageFilter.GaussianBlur(32)),rect)
    return s
def pop(s,t):
    s=redact(s);a=beats[0];v=ramp(t,a,a+.48)*(1-ramp(t,dur-.5,dur-.04));z=come(t,0,.68)
    backdrop=atmosphere('dark').copy()
    # Fine dot field stays in the focal plane behind the device.
    dr=ImageDraw.Draw(backdrop)
    for y in range(14,768,17):
        for x in range(12,920,17):
            if abs(x-460)>160:dr.ellipse((x,y,x+1,y+1),fill='#515d61')
    w=round(289+28*z+15*t/dur-16*v);dev=padphone(s,w)
    cy=417-z*32+11*v;shadow(backdrop,dev,460,cy,.75,14,22);center(backdrop,dev,460,cy)
    if v:
        backdrop=Image.blend(backdrop,Image.new('RGB',SIZE,'#030609'),v*.51)
        l,u,r,b=cfg['roi'];cx=460+(l+r-1)*w/2;yy=cy+(u+b-1)*w*s.height/s.width/2
        piece=region(s);size=min(794,585*piece.width/piece.height);size=mix(w*(r-l),size,v)
        piece=rounded(scale(piece,size),int(22*v+4))
        xx=mix(cx,460,v);yy=mix(yy,375,v)
        shadow(backdrop,piece,xx,yy,.45*v,26,26);center(backdrop,piece,xx,yy)
    return backdrop
def spot(s,t):
    s=redact(s);a,b=beats;v=ramp(t,a,a+.45);z=1+.09*t/dur
    im=window(s,SIZE,.5,cfg.get('viewport_y',.18),z)
    bg=Image.blend(im,soft(im),.18*v);bg=Image.blend(bg,Image.new('RGB',SIZE,'#08141a'),.69*v)
    l,y,r,u=cfg['roi'];vw=s.width/z;vh=vw*H/W
    cy=max(vh/2,min(s.height-vh/2,s.height*cfg.get('viewport_y',.18)))
    origin_x=W*.5+((l+r)*.5-.5)*W*z
    origin_y=H*.5+((y+u)*s.height*.5-cy)*W/vw
    # Lift the selected region into a shallow ellipse of light, leaving no duplicate.
    lifted=Image.blend(im,soft(im),.92*v)
    lifted=Image.blend(lifted,Image.new('RGB',SIZE,'#08141a'),.75*v)
    mask=Image.new('L',SIZE)
    ImageDraw.Draw(mask).ellipse((origin_x-174,origin_y-172,origin_x+174,origin_y+172),fill=255)
    bg=Image.composite(lifted,bg,mask.filter(ImageFilter.GaussianBlur(25)))
    x=mix(origin_x,195,v);yy=mix(origin_y,380,v)
    tok=region(s);tok=rounded(scale(tok,mix(W*(r-l)*z,min(212,235*tok.width/tok.height),v)),round(8+v*27))
    shadow(bg,tok,x,yy,v*.42,15,17);center(bg,tok,x,yy,v)
    q=come(t,b,.45);txt=word(cfg['callout'],65,492,'#fff','cn',.5)
    if q:
        tile=solid((txt.width+30,txt.height+43));tile.alpha_composite(txt,(12,6));stroke(tile,(12,txt.height+16),txt.width,come(t,b+.14,.35))
        center(bg,rot(tile,3),592+35*(1-q),382,q)
    return bg
def chain(im,t):
    # The gesture stays above a short two-beat caption.
    bg=anchor(im,1.06+.036*ramp(t,beats[2]-.15,beats[2]+.2));put(bg,fadepanel('#050a11',420,350),0,0,.78)
    for j in range(2):
        a,b=beats[j*2:j*2+2];p=come(t,a,.26);q=come(t,b,.32)
        out=ramp(t,beats[2]-.17,beats[2]+.055) if not j else 0
        if not p or out>=1:continue
        left=word(cfg['labels'][j*2],62,328,'#fff','cn',.5)
        right=word(cfg['labels'][j*2+1],62,465,'#fff','cn',.5)
        group=solid((left.width+right.width+56,122))
        group.alpha_composite(left,(12,14))
        if q:
            right2=solid(right.size);put(right2,right,0,0,q)
            group.alpha_composite(right2,(left.width+38,round(14+32*(1-q))))
            stroke(group,(left.width+34,91),right.width+6,come(t,b+.12,.42))
        group=rot(group,1.6);xx=460;yy=644+38*(1-p)-44*out
        shadow(bg,group,xx,yy,.65*p*(1-out),4,6);center(bg,group,xx,yy,p*(1-out))
    return bg
@lru_cache(16)
def vector(kind,color):
    m=solid((176,176));d=ImageDraw.Draw(m);sw=8
    def line(*ps):d.line(ps,fill=color,width=sw,joint='curve')
    def rect(x,y,X,Y,r=12):d.rounded_rectangle((x,y,X,Y),r,outline=color,width=sw)
    if kind=='search':
        d.ellipse((21,18,120,117),outline=color,width=sw);line((106,104),(154,152))
    elif kind=='wallet':
        rect(17,45,156,143,18);line((24,48),(122,17),(132,45));rect(100,73,158,115,10);d.ellipse((115,88,124,97),fill=color)
    elif kind=='video':
        rect(13,35,163,144,32);d.polygon([(73,60),(73,120),(121,90)],fill=color)
    elif kind=='live':
        d.ellipse((72,72,104,104),fill=color)
        for r in (44,72):
            for offset in (0,180):d.arc((88-r,88-r,88+r,88+r),offset-48,offset+48,fill=color,width=sw)
    elif kind=='store':
        rect(28,75,148,149);line((14,77),(36,29),(140,29),(162,77),(14,77));rect(67,96,108,146)
    elif kind=='chat':
        rect(16,26,157,129,36);line((50,118),(39,155),(85,125))
        for x in (55,89,123):d.ellipse((x-7,70,x+7,84),fill=color)
    else:raise ValueError('不支持的图标 '+str(kind))
    return scale(m,62)
def summary(t):
    bg=atmosphere('mint').copy();z=ramp(t,beats[-1]-.03,beats[-1]+.52)
    for j,(a,s,ico) in enumerate(zip(beats,cfg['labels'],cfg['icons'])):
        v=come(t,a,.44);p=spring(t,a,.52)
        if not v:continue
        w=round(548-55*z);h=round(117-12*z)
        row=card(w,h,23,'#fdfffc');symbol=vector(ico,cfg.get('ink','#17735b'))
        center(row,symbol,71,h/2)
        ls=word(s,49,w-173,'#142b28','cn',.5)
        put(row,ls,141,(h-ls.height)/2)
        x=460-108*(1-p);y=mix(158+150*j,105+127*j,ramp(t,beats[-1]-.23,beats[-1]+.22))
        shadow(bg,row,x,y,.15*v,9,12);center(bg,row,x,y,v)
    if z:
        label=word(cfg['conclusion'],108,792,'#0e392e','cn',0.5)
        yy=627+42*(1-z);mark=solid((label.width+46,label.height+55))
        stroke(mark,(15,label.height+14),label.width,come(t,beats[-1]+.16,.45),accent)
        mark.alpha_composite(label,(18,7));center(bg,mark,460,yy,z)
    return window(bg,SIZE,.5,.53,1+.052*ramp(t,beats[-1]+.28,dur)) if z else bg
def validate_source(s):
    if not Path(s).is_file():raise ValueError('找不到本机输入 '+str(s))
    return Path(s)
def render(config,out,mute=False,proof=None):
    global cfg,beats,dur,fps,accent
    ink.cache_clear();font.cache_clear()
    config=config.resolve();cfg=json.loads(config.read_text());check(cfg)
    beats=cfg['beats'];dur=cfg['duration'];fps=cfg.get('fps',25);accent=cfg.get('accent','#ffb74e')
    n=round(fps*dur);idx=IDS.index(cfg['id']);start=cfg.get('start',0)
    def asset(k):return validate_source((config.parent/cfg[k]).resolve())
    audio=cfg.get('audio',True) and not mute
    src=asset('source') if idx in (0,1,2,3,6) or audio else None
    scr=asset('screen') if idx in (0,4,5) else None
    if out.suffix.lower()!='.mp4':raise ValueError('请指定 mp4 输出路径')
    if out.resolve() in (config,src,scr):raise ValueError('禁止覆盖原始输入')
    out.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pan-host-',dir=out.parent) as d:
        tmp=Path(d);movie=tmp/'composition.mp4';mattes=None
        if idx==1:
            matte=tmp/'matte';inter=tmp/'crop.mp4'
            pack=sp.Popen(ffmpeg()+['-f','rawvideo','-pix_fmt','rgb24','-s','920x768','-r',str(fps),'-i','-','-an','-c:v','libx264','-crf','14','-pix_fmt','yuv420p','-preset','ultrafast',str(inter)],stdin=sp.PIPE)
            try:
                for fr in stream(src,start,n):pack.stdin.write(anchor(fr).tobytes())
            finally:pack.stdin.close();status=pack.wait()
            if status:raise ValueError('制作遮罩用的内容窗失败')
            sp.run(['swiftc','-O',str(Path(__file__).with_name('matte.swift')),'-o',str(matte)],check=True)
            mattes=tmp/'masks';sp.run([str(matte),str(inter),str(mattes)],check=True)
            if len(list(mattes.glob('*.png')))!=n:raise ValueError('帧数和遮罩数量不符')
        hosts=stream(src,start,n) if idx in (0,1,2,3,6) else None
        screens=stream(scr,cfg.get('screen_start',0),n,cfg.get('screen_speed',1),True) if scr else None
        args=ffmpeg()+['-f','rawvideo','-pix_fmt','rgb24','-s','920x768','-r',str(fps),'-i','-']
        if audio:args+=['-ss',str(start),'-t',str(n/fps),'-i',str(src),'-map','0:v','-map','1:a:0','-af','afade=t=in:st=0:d=0.018,afade=t=out:st=%.3f:d=0.025'%(n/fps-.025),'-ar','48000','-c:a','aac','-b:a','160k']
        else:args+=['-an']
        job=sp.Popen(args+['-c:v','libx264','-preset','veryfast','-crf','15','-pix_fmt','yuv420p','-movflags','+faststart',str(movie)],stdin=sp.PIPE)
        try:
            for i in range(n):
                t=i/fps
                im=next(hosts) if hosts else None;s=next(screens) if screens else None
                if idx==0:im=metric(im,s,t)
                elif idx==1:
                    m=Image.open(mattes/f'{i:06}.png').convert('L')
                    if m.getextrema()[1]<128:raise ValueError(f'第{i}帧无法确认人像，需复核素材')
                    im=behind(im,m,t)
                elif idx==2:im=shrink(im,t)
                elif idx==3:im=labels(im,t)
                elif idx==4:im=pop(s,t)
                elif idx==5:im=spot(s,t)
                elif idx==6:im=chain(im,t)
                elif idx==7:im=summary(t)
                job.stdin.write(im.convert('RGB').tobytes())
                if proof and i==min(n-1,round(cfg.get('cover',dur*.8)*fps)):im.convert('RGB').save(proof,quality=94)
        finally:
            job.stdin.close();status=job.wait()
            for g in (hosts,screens):
                if g:g.close()
        if status:raise ValueError('合成失败')
        movie.replace(out)
    print(json.dumps(dict(template=cfg['id'],frames=n,output=str(out),sha256=hashlib.sha256(out.read_bytes()).hexdigest()),ensure_ascii=False))
if __name__=='__main__':
    pa=argparse.ArgumentParser(description='真人合成动效。配置路径相对于参数文件，时间单位为秒。')
    pa.add_argument('config',type=Path);pa.add_argument('output',type=Path);pa.add_argument('--mute',action='store_true');pa.add_argument('--cover',type=Path)
    a=pa.parse_args()
    if a.cover and (a.cover.suffix.lower() not in ('.jpg','.jpeg','.png') or a.cover.exists()):pa.error('封面需要新的图片路径')
    render(a.config,a.output,a.mute,a.cover)
