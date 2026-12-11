"""Rank source-time review windows from supplied observations, never auto-protect them."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
from unicodedata import normalize

from field_cut import filled, ok, sec

PROTOCOL = 'field-candidates-v1'
GUIDE = 'references/field-candidates.md'
CUES = {
    'opening': '先看主张中的变化能否看清，再找交回现场的时刻。',
    'action': '原速连看起势、动作和结果，延长到回应结束。对照提早切走丢了什么。',
    'reaction': '核对同一现场的起因、当事人和回应。听清前后一句再定出点。',
    'history': '先看事件如何改变关系，再试地图交代位置。演绎须标明示意，另核年代、地点及史实。',
    'ending': '让末句分别落在人与实物同框、留景两案。静音看最后一帧，再复听末字与呼吸。',
}


def _words(row, key):
    words = row.get(key, [])
    ok(isinstance(words, list) and all(filled(w) for w in words), key + ' 须为非空词语组成的数组')
    return words


def _norm(value):
    return normalize('NFKC', value).strip().casefold()


def _entries(rows, name):
    ok(isinstance(rows, list), name + ' 须为数组')
    seen = set()
    for row in rows:
        ok(isinstance(row, dict) and filled(row.get('id')) and row['id'] not in seen,
           name + ' 每行须有唯一 id')
        seen.add(row['id'])
        yield row


def clipto_rows(payload):
    """Convert archived Clipto sentence pages locally. Never carry tickets or infer an identity."""
    ok(isinstance(payload, dict) and isinstance(payload.get('pages'), list), '需要现场候选的 pages 数组')
    rows = {}
    for page in payload['pages']:
        ok(isinstance(page, dict) and isinstance(page.get('files'), list), '缺候选文件清单')
        for item in page['files']:
            meta = item.get('file', {})
            src = meta.get('id')
            length = meta.get('duration_ms')
            ok(filled(src) and sec(length) and length > 0, '缺索引原件 id 或时长')
            for sentence in item.get('transcript', {}).get('sentences', []):
                a, b = sentence.get('start_ms'), sentence.get('end_ms')
                ok(sec(a) and sec(b) and a < b <= length and filled(sentence.get('text')),
                   '转写时码越界或空句，请复核索引原件 ' + src)
                key = f'clipto:{src}:{a}-{b}'
                row = {'id': key, 'source': 'clipto:' + src, 'file': meta.get('name'),
                       'source_status': item.get('source_status', 'unknown'), 'duration': length / 1000,
                       'in': a / 1000, 'out': b / 1000, 'transcript': sentence['text']}
                ok(key not in rows or rows[key] == row, '相同索引区间记录冲突 ' + key)
                rows[key] = row
    return list(rows.values())


def _location(row):
    """A sampled frame is a point, not a made-up interval around the frame."""
    a, b = row.get('in'), row.get('out')
    if 'at' in row:
        ok('in' not in row and 'out' not in row and sec(row['at']), '单帧只写原片秒 at')
        a = b = row['at']
    else:
        ok(sec(a) and sec(b) and a < b, '原片秒 in/out 无效 ' + row['id'])
    d = row.get('duration')
    ok(d is None or (sec(d) and a < d and b <= d), '超过原件时长 ' + row['id'])
    return a, b


def _index(rows):
    groups = defaultdict(list)
    lengths = {}
    for r in rows:
        ok(filled(r.get('source')), '缺唯一原片标识 ' + r['id'])
        _location(r)
        _words(r, 'tags')
        for key in ('event', 'subject', 'origin', 'visible', 'transcript', 'speaker'):
            ok(key not in r or filled(r[key]), '请核对 ' + key + ' ' + r['id'])
        if r.get('duration') is not None:
            ok(lengths.setdefault(r['source'], r['duration']) == r['duration'],
               '同一原件时长冲突 ' + r['source'])
        if (all(r.get(k) for k in ('visible', 'event', 'subject', 'tags'))
                and r.get('origin') in ('original', 'illustration', 'archive')
                and r.get('source_status') != 'missing'):
            groups[(r['source'], r['event'], r['subject'], r['origin'])].append(r)
    for row in rows:
        if row['source'] in lengths:
            _location(dict(row, duration=lengths[row['source']]))
    for group in groups.values():
        group.sort(key=_location)
    return groups, lengths


def _chains(rows, steps):
    # For each observed start, require a later observation of each successive step.
    # No pairing across sources/events/subjects. Keep the closest start for a common end.
    if not steps:
        return []
    by_end = {}
    for i, row in enumerate(rows):
        if steps[0] not in row['tags']:
            continue
        chain = [row]
        for nxt in rows[i+1:]:
            if len(chain) == len(steps):
                break
            if (_location(nxt)[0] >= _location(chain[-1])[1]
                    and _location(nxt)[0] > _location(chain[-1])[0]
                    and steps[len(chain)] in nxt['tags']):
                chain.append(nxt)
        if len(chain) == len(steps) and _location(chain[0])[0] < _location(chain[-1])[1]:
            by_end[chain[-1]['id']] = chain
    return list(by_end.values())


def _window(rows, lengths):
    source = rows[0]['source']
    a, b = _location(rows[0])[0], _location(rows[-1])[1]
    length = lengths.get(source)
    # The handles are proposed playback, never part of the observed action.
    return {'source': source, 'in': a, 'out': b, 'duration': length,
            'review_in': max(0, a - 2), 'review_out': min(length, b + 2) if length else None,
            'check_after_seconds': 2 if not length else None}


def _suggest(beat, groups, lengths):
    kind = beat['kind']
    options = []
    if beat['subject'] and len(beat['steps']) >= 2:
        options.append(('person' if kind == 'ending' else kind, beat['steps'], beat['subject']))
    if kind == 'ending' and beat.get('scene_steps'):
        options.append(('scene', beat['scene_steps'], beat['scene_subject']))
    for variant, steps, subject in options:
        for (source, event, person, origin), rows in groups.items():
            if subject != person or (beat.get('event') and beat['event'] != event):
                continue
            if origin != 'original' and kind not in ('history', 'opening'):
                continue
            if beat.get('source') and beat['source'] != source:
                continue
            if beat.get('speaker'):
                rows = [r for r in rows if r.get('speaker') == beat['speaker']]
            for chain in _chains(rows, steps):
                result = _window(chain, lengths)
                gaps = [[_location(x)[1], _location(y)[0]] for x, y in zip(chain, chain[1:])
                        if _location(x)[1] < _location(y)[0]]
                result.update(variant=variant, subject=subject, event=event, origin=origin,
                              status='review', gaps_to_review=gaps,
                              use='示意，不能作史实证据' if origin == 'illustration' else
                                  '另核时间、地点及史实' if kind == 'history' else '回看原件',
                              observations=[dict(step=step, **{k: r[k] for k in
                                  ('id', 'at', 'in', 'out', 'visible', 'evidence') if k in r})
                                            for step, r in zip(steps, chain)])
                yield result


def _leads(beat, rows, lengths, used):
    words = beat.get('keywords') or beat['steps']
    for r in rows:
        if r['id'] in used or any(beat.get(k) and r.get(k) and beat[k] != r[k]
                                  for k in ('subject', 'event', 'speaker', 'source')):
            continue
        text = ' '.join(r.get(k, '') for k in ('visible', 'transcript'))
        hits = [w for w in words if _norm(w) in _norm(text)]
        if not hits:
            continue
        item = _window([r], lengths)
        item.update(id=r['id'], matched=hits, status='locate_only',
                    cue='核对原片、出镜人和前后动作。转写只用于定位。')
        for k in ('file', 'transcript', 'visible', 'source_status'):
            if k in r:
                item[k] = r[k]
        yield item


def build(brief):
    """Pure planning pass. field_actions are managed and verified separately."""
    raw = brief.get('field_candidates', [])
    if isinstance(raw, dict):
        raw = clipto_rows(raw)
    rows = list(_entries(raw, 'field_candidates'))
    groups, lengths = _index(rows)
    tasks, result = [], []
    for b in _entries(brief.get('field_beats', []), 'field_beats'):
        kind = b.get('kind')
        ok(filled(kind) and kind in CUES and filled(b.get('intent')), '请填本段 kind 和 intent')
        for key in ('subject', 'scene_subject', 'event', 'source', 'speaker'):
            ok(key not in b or filled(b[key]), '请核对本段 ' + key)
        for key in ('steps', 'scene_steps', 'keywords'):
            _words(b, key)
        ok(not b.get('scene_steps') or (kind == 'ending' and b.get('scene_subject')),
           '留景对照须明确收尾景物 scene_subject')
        beat = dict(b, steps=b.get('steps', []), subject=b.get('subject'))
        if not beat['subject'] or len(beat['steps']) < 2:
            tasks.append(dict(beat=b['id'], cue='标明主体并拆出至少两步可见变化，逐步找原片时点。'))
        choices = list(_suggest(beat, groups, lengths))
        choices.sort(key=lambda x: (x['variant'], sum(z-a for a,z in x['gaps_to_review']),
                                    x['source'], x['in']))
        used = {r['id'] for c in choices for r in c['observations']}
        leads = sorted(_leads(beat, rows, lengths, used),
                       key=lambda x: (-len(x['matched']), x['source'], x['in']))
        if not choices and kind != 'ending' and beat['subject'] and len(beat['steps']) >= 2:
            need = ' → '.join(beat['steps'])
            cue = ('另找能看清关系变化的实拍或演绎，区分示意与史料。' if kind == 'history'
                   else '回找同一现场的起因与回应，缺片时登记补拍。')
            tasks.append(dict(beat=b['id'], cue=f"{beat['subject']}，核对 {need}。{cue}"))
        if kind == 'ending':
            for v, label in [('person', '留人'), ('scene', '留景')]:
                if not any(c['variant'] == v for c in choices):
                    tasks.append(dict(beat=b['id'], cue='补找' + label + '案，写明末句落点和新增信息。'))
        result.append(dict(id=b['id'], kind=kind, intent=b['intent'], cue=CUES[kind],
                           candidates=choices, leads=leads))
    if not result:
        tasks.append(dict(beat=None, cue='在 field_beats 写第一眼、关键变化与末句。逐段列主体及可见动作顺序。'))
    if not groups:
        tasks.append(dict(beat=None, cue='回看原件，给 field_candidates 补源秒、主体、事件、画面描述与动作标签。'))
    return dict(protocol=PROTOCOL, guide=GUIDE, beats=result, tasks=tasks,
                counts=dict(rows=len(rows), candidates=sum(len(x['candidates']) for x in result),
                            leads=sum(len(x['leads']) for x in result), tasks=len(tasks)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='从已观察时点提出外拍回看候选，不改保护区间。')
    parser.add_argument('brief', type=Path, help='本期 brief JSON')
    parser.add_argument('--onsite', type=Path, help='另附本机存档的现场转写 pages JSON')
    opts = parser.parse_args()
    data = json.loads(opts.brief.read_text(encoding='utf-8'))
    if opts.onsite:
        data.setdefault('field_candidates', []).extend(clipto_rows(
            json.loads(opts.onsite.read_text(encoding='utf-8'))))
    print(json.dumps(build(data), ensure_ascii=False, indent=2, allow_nan=False))
