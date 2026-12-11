"""Outdoor edit evidence. Detection is temporal, never a claim to understand the image."""
import math
from pathlib import Path

PROTOCOL = 'field-cut-v1'
GUIDE = dict(protocol=PROTOCOL, guide='references/field-cut.md',
             opening='让主张中的动作或变化在手机上看得见，注明何时交回现场。',
             turn='先试保留完整动作和反应。历史因果先展示变化，再用地图或花字总结。',
             ending='结论压在什么人或物上？和延长原镜、切空镜逐项对照。',
             audit='使用 scene_guard.py 核对实际时间线中的源片重叠、动作范围、片头、转折与结尾。')


def ok(condition, msg):
    if not condition:
        raise ValueError(msg)


def sec(v):
    return type(v) in (float, int) and math.isfinite(v) and v >= 0


def filled(v):
    return isinstance(v, str) and bool(v.strip())


def actions(brief):
    entries = brief.get('field_actions', [])
    ok(isinstance(entries, list), 'field_actions 须为数组')
    ids = set()
    for x in entries:
        ok(isinstance(x, dict) and all(filled(x.get(k)) for k in ('id','source','why'))
           and x['id'] not in ids and sec(x.get('in')) and sec(x.get('out')) and x['out'] > x['in'],
           '关键动作请登记唯一 id、原片 source、起止 in/out 和保护理由 why')
        ids.add(x['id'])
    return entries


def source_rows(timeline):
    from scene_guard import spans
    result, unknown = [], []
    for n,(a,b,s) in enumerate(spans(timeline), 1):
        if s.get('layer', 0) != 0 or s.get('visible', True) is False:
            continue
        label = str(s.get('id') or n)
        raw = s.get('raw_source')
        key = raw or s.get('path') or s.get('source')
        if key and Path(key).suffix.lower() in {'.jpg','.jpeg','.png','.webp','.svg','.heic'}:
            continue
        i = s.get('source_in', s.get('raw_in'))
        if i is None and not raw:
            i = s.get('src', s.get('start'))
        j = s.get('source_out', s.get('raw_out'))
        if j is None and sec(i) and not s.get('speed_curve') and s.get('speed', 1) == 1:
            j = i + b - a
        if not (filled(key) and sec(i) and sec(j) and j > i):
            unknown.append(label)
            continue
        result.append(dict(key=str(Path(key)), label=label, at=a, end=b, lo=i, hi=j))
    return sorted(result,key=lambda r:r['at']), unknown


def build(plan,timeline,duration):
    cfg = plan.get('field_cut')
    if cfg is None:
        return {}
    ok(cfg.get('protocol') == PROTOCOL and plan.get('family')=='field','外拍复核版本或范围错误')
    rows, unknown = source_rows(timeline)
    fps = timeline['fps']
    tasks = {}
    def add(code, at, end, cue, **data):
        tasks['outdoor.'+code] = dict(kind='outdoor', at=at, end=end, cue=cue, fixed=None, **data)
    for phase, left, right in [('opening',0,min(duration,20)),('turn',0,duration),
                               ('ending',max(0,duration-20),duration)]:
        add(phase,left,right,GUIDE[phase],mode=phase)
    if unknown:
        add('unmapped',0,duration,'主轨或插镜缺源入出点，按原片核对重复与动作',mode='unmapped',shots=unknown)
    seen = {}
    for idx,r in enumerate(rows,1):
        previous = seen.setdefault(r['key'],[])
        for j,old in previous:
            lo,hi=max(r['lo'],old['lo']),min(r['hi'],old['hi'])
            if (hi-lo)*fps < 1-1e-6:
                continue
            add(f'reuse.{j}.{idx}',r['at'],r['end'],'核对同源重复。无设计意图的重放退回。',
                mode='reuse', source=Path(r['key']).name, first=old['at'], pair=[old['label'],r['label']],
                overlap=[round(lo,5),round(hi,5)], seconds=round(hi-lo,5))
        previous.append((idx,r))
    for act in actions(plan['brief']):
        matches=[r for r in rows if r['key']==str(Path(act['source']))]
        # Only join physically consecutive intervals of a single take, including across crops.
        runs=[]
        for r in matches:
            if (runs and abs(r['at']-runs[-1]['end']) < .5/fps and
                    abs(r['lo']-runs[-1]['hi']) < .5/fps):
                runs[-1].update(end=r['end'],hi=r['hi'])
            else:
                runs.append(dict(r))
        kept=[r for r in runs if r['lo']<=act['in']+.5/fps and r['hi']>=act['out']-.5/fps]
        best=next(iter(kept),None) or max(runs,key=lambda r:min(r['hi'],act['out'])-max(r['lo'],act['in']),default={})
        add('action.'+act['id'],best.get('at',0),best.get('end',duration),act['why'],
            mode='action', source=Path(act['source']).name, protected=[act['in'],act['out']],
            covered=bool(kept), found=[[r['lo'],r['hi']] for r in runs])
    return tasks


def verify(point,row):
    mode=point['mode']
    ok(row.get('status')=='pass','外拍疑点未处置')
    def require(*keys):
        ok(all(filled(row.get(k)) for k in keys),'请补充 '+', '.join(keys))
    if mode=='reuse':
        ok(row.get('decision') in ('planned_return','distinct_detail'),'无意重放须换源段后重审')
        require('intent','difference')
        ok(row['intent'].strip()!=row['difference'].strip(),'重现动机与新增信息须分开写')
    elif mode=='action':
        ok(point['covered'],'原片关键动作被截断或未映射，须重剪或重新规划')
        require('peak','reaction')
    elif mode=='unmapped':
        require('manual_evidence')
        ok(row.get('checked')==point['shots'],'补核每一条缺源时码的镜头')
    else:
        ok(sec(row.get('at')) and point['at']<=row['at']<point['end'],'实片观察时码超出本段')
        require('line','visible','alternative')
        if mode=='opening':
            require('framing')
        if mode=='ending':
            require('last_frame')
