"""Look for a storytelling job in the line, then match the actual shot before rendering."""
import json
from pathlib import Path
import re
import subprocess
import sys
import argparse
ROOT = Path(__file__).resolve().parents[1]
RULES = {
    'host-metric': (r'\d[\d.,]*\s*(?:[%％]|倍|万|亿|元|公斤|公里|台|家)', '是否有与数字同拍的手势，口径和实录在哪里'),
    'behind-title': (r'就像|这就是|所谓|叫做|叫作|这个概念|意味着|一句话|会员店|其实就是', '主题短词是否读得清，人像轮廓能否分离'),
    'host-list': (r'、[^、]+、|第一.{0,28}第二|三[项个种点]', '是否有数指、摊手等可保留的动作'),
    'gesture-words': (r'、[^、]+、|第一.{0,28}第二|三[项个种点]', '逐个指向何处，哪些区域不能盖字'),
    'phone-popout': (r'搜[索一到]|查到|找到|结果页|搜一下|回复|显示|出现了|回答', '何时看到真实结果，能否框到不含隐私的原始区域'),
    'ui-spotlight': (r'入口|点击|点开|打开|查看|找到订单|从这里|进入', '是否只讲入口，具体实测还需结果页'),
    'host-causal': (r'因为|所以|越.{0,20}越|就会|就能|带来|就愿意|愿意|导致|从而', '是否有两层因果及对应的表演动作'),
    'entry-summary': (r'(入口|渠道|路径|通道|直播|短视频|流量|来源)', '四项是否能归为同一个明确概念'),
}
def shortlist(spoken):
    return [key for key,(pattern,_) in RULES.items() if re.search(pattern,spoken or '')]
def infer(scene,catalog):
    data=scene.get('composite')
    if not isinstance(data,dict) or not data.get('cue') or not data.get('focus') or not data.get('source'):
        return []
    requested=scene.get('use_template','')
    if requested and not isinstance(requested,str):return []
    ids={requested.partition('@')[0]} if requested else set(shortlist(scene.get('spoken')))
    return [c['name'] for c in catalog if c.get('current') and c['id'] in ids.intersection(RULES)]
def questions(brief):
    return [{'scene':s['id'],'options':[{'id':k,'check':RULES[k][1]} for k in shortlist(s.get('spoken'))]}
            for s in brief.get('motion_scenes',[]) if s.get('spoken') and not s.get('use_template') and shortlist(s.get('spoken'))]
def resolve(config):
    c=json.loads(config.read_text())
    if c.get('id') not in RULES:raise ValueError('未识别的融合模板')
    card=next((x for x in json.loads((ROOT/'references/motion-library.json').read_text())['templates']
               if x['id']==c['id'] and x['version']==c.get('version') and x['current']),None)
    if not card:raise ValueError('版本与正式目录不符')
    return card
def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--spoken')
    cli.add_argument('--config',type=Path)
    cli.add_argument('--output',type=Path)
    cli.add_argument('--mute',action='store_true')
    cli.add_argument('--plan',type=Path)
    cli.add_argument('--scene')
    opt=cli.parse_args()
    if opt.spoken:
        print(json.dumps([{'id':key,'check':RULES[key][1]} for key in shortlist(opt.spoken)],ensure_ascii=False));return
    if not opt.config or not opt.output:cli.error('给出 --spoken 或 --config 及 --output')
    card=resolve(opt.config)
    if opt.plan or opt.scene:
        if not (opt.plan and opt.scene):cli.error('请同时指定本期 --plan 和 --scene')
        hits=json.loads(opt.plan.read_text())['motion_library']['matches']
        if not any(h['scene']==opt.scene and h['selected'] and h['template']==card['id'] and h['version']==card['version'] for h in hits):
            cli.error('本版方案没有在该段选择这一模板和版本')
    runtime=Path.home()/'Library/Application Support/PanyuefeiVideoEditor/host-runtime/bin/python3'
    cmd=[str(runtime if runtime.is_file() else sys.executable),str(ROOT/card['source']['engine_relative_to_skill']),str(opt.config),str(opt.output)]
    if opt.mute:cmd.append('--mute')
    subprocess.run(cmd,check=True)
if __name__=='__main__':main()
