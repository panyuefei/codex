"""Generate high-resolution engraved lettering for the moving rail."""
from pathlib import Path
import json, sys, os
from PIL import Image, ImageDraw, ImageFont

W,H=1024,750

def chinese():
    paths=[Path(os.environ.get('PANTAN_FONT','/System/Library/Fonts/PingFang.ttc'))]
    paths+=list(Path('/System/Library/AssetsV2').glob('*/**/PingFang.ttc'))
    return str(next(p for p in paths if p.is_file()))

def typography(cfg):
    cn=chinese(); digit='/System/Library/Fonts/Supplemental/DIN Alternate Bold.ttf'
    if not Path(digit).is_file():digit=cn
    im=Image.new('RGB',(W*len(cfg['stops']),H))
    d=ImageDraw.Draw(im)
    def write(x,y,value,size,file,channel=0):
        index=0
        if file==cn and Path(file).name=="PingFang.ttc":
            index=11 if channel==0 else 7
        font=ImageFont.truetype(file,size,index=index)
        col=tuple(255 if i==channel else 0 for i in range(3))
        d.text((x,y),value,font=font,fill=col,anchor='lm')
    for i,s in enumerate(cfg['stops']):
        x=i*W
        write(x+78,228,s['value'],256,digit)
        write(x+438,197,s['label'],90 if len(s['label'])<=5 else 70,cn)
        if s.get('note'): write(x+443,343,s['note'],61,cn,1)
        if s.get('second'): write(x+443,425,s['second'],61,cn,2)
    return im.convert('RGBA')

if __name__=='__main__':
    cfg=json.loads(Path(sys.argv[1]).read_text())
    Path(sys.argv[2]).write_bytes(typography(cfg).tobytes())
