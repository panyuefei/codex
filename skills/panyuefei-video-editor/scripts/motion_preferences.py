"""Recall approved examples by the relationship in the current line. Never commit media."""
import re
import unicodedata
from pathlib import PurePosixPath


def norm(s):
    return re.sub(r'[\s、·・|｜]+','',unicodedata.normalize('NFKC',s).casefold())


def exact(card, terms):
    keys = [card['name'], card['id'], card['id']+'@'+card['version'], *card['match']['tags']]
    labels = {norm(k) for k in keys}
    return any(norm(v) in labels for v in terms)


def _test(rule, s):
    if any(re.search(p,s) for p in rule.get('exclude',[])):
        return False
    return any(all(re.search(p,s) for p in paths) for paths in rule.get('any',[]) if paths)


def examples(scene, sources, tags, prior=''):
    # A direct result has a higher evidentiary bar than an illustration.
    line=scene.get('spoken','').strip()
    if not line or scene.get('use_template') or scene.get('requires_original_footage') or scene.get('purpose')=='evidence':
        return []
    if re.search(r'真实[的地]?(?:客流|成交|交易|金额|数据|客单|结果|回款)|实测|实际(?:到账|回款|收款|成交|客流)|到账记录|转化率|实机操作|原始凭证|订单截图',line):
        return []
    out=[]
    for src in sources:
        for clip in src['clips']:
            if not clip.get('observed'):continue
            hit=set(tags).intersection(clip['tags'])-{src.get('author'), '卡兹克','数字生命卡兹克','MiniMax','MiniMax AI','H3','豆包','豆包工作','剪映','千问','千问办公'}
            rule = clip.get('context_match',{})
            accepted=clip.get('accepted_example')
            combined=prior[-96:]+' '+line if prior else line
            # The preceding line may set up the premise but must never supply the payoff.
            semantic=_test(rule,line) or (rule.get('current') and re.search(rule['current'],line) and _test(rule,combined))
            if rule.get('exclude') and any(re.search(p,line) for p in rule['exclude']):continue
            if accepted and rule:
                # A generic tag alone cannot assert the approved narrative relation.
                if not semantic and not set(rule.get('specific_tags',[])).intersection(hit):continue
                if not semantic and any(re.search(p,line) for p in rule.get('insufficient',[])):continue
            elif not (hit or semantic):continue
            row=dict(id=clip['id'],scene=scene['id'].strip(),source=src['title'],url=src['url'],time=clip['time'],
                     title=clip['title'],use=clip['use'],avoid=clip['avoid'],test=clip['test'],
                     library_directory=src['library_directory'],status=clip.get('status','原段参考'),
                     basis='context' if semantic else 'tag',selection='reference_only',selected=False)
            if accepted:
                row.update(accepted_example=accepted,selection='approved_sample',
                           priority_reason=accepted['trigger'],skip_if=accepted['avoid'],
                           adaptation=accepted['reuse'],scope=accepted['scope'])
                row['local_example']=str(PurePosixPath(src['library_directory'])/accepted['sample'])
            out.append(row)
    return sorted(out,key=lambda v:(v['selection']!='approved_sample',v['basis']!='context'))


def suggest(scene, catalog, tags):
    """A missing input is a request to check a shot, not authorization to fabricate one."""
    if scene.get('use_template') or scene.get('requires_original_footage') or scene.get('purpose')=='evidence':
        return []
    line=scene.get('spoken','')
    picks=[]
    for c in catalog:
        rule=c['match']
        if not c['current'] or rule.get('layer')=='background':continue
        context=rule.get('context_match',{})
        numeric = re.findall(r"[0-9一二三四五六七八九十百]+(?:[.]\d+)?(?:%|％|倍|万|亿|元)",line)
        direct = exact(c,tags)
        if not direct and c["id"] == "paper-perspective-number" and len(numeric) != 1:continue
        if not direct and c["id"] == "motiongit-news-desk" and len(numeric) < 2 and not re.search("三组|三笔",line):continue
        if c["id"] == "motiongit-cool-3d-intro" and re.search("我登台啦|登台了|开始登台|现场原声|原声原画",line):continue
        if not (direct or _test(context,line)):continue
        evidence=rule.get('evidence_block') or {}
        if evidence:
            need=evidence['key']
        else:
            need=next((v for k,v in [('requires_source_page','source_page'),('requires_field_take','field_take'),
               ('requires_common_record','record_group'),('requires_time_rewind','time_rewind'),
               ('requires_object_opener','object_opener'),('requires_cutaway','cutaway')] if rule.get(k)),'objects')
        picks.append(dict(scene=scene['id'],template=c['id']+'@'+c['version'],name=c['name'],selected=False,
                          input=need,fields=evidence.get('fields',[]),reason=context.get('reason') or c['name'],
                          boundaries=c.get('boundaries',[]),status='check_inputs'))
    return picks
