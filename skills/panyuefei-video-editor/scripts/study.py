#!/usr/bin/env python3
"""Find a personal reference film by editing question, or inspect a time in a full-film card."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'references'


def read(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8'))


def as_text(value):
    if isinstance(value, dict):
        return ' '.join(as_text(i) for i in value.values())
    if isinstance(value, list):
        return ' '.join(as_text(i) for i in value)
    return str(value)


def clock(value):
    fields = value.split(':')
    if not 1 <= len(fields) <= 3:
        raise ValueError('时间可写为秒或 mm:ss')
    seconds = 0
    for item in fields:
        number = float(item)
        if not 0 <= number < float('inf'):
            raise ValueError('时间须为非负有限数值')
        seconds = seconds * 60 + number
    return seconds


def section(items, second, until):
    found = []
    for pos,row in enumerate(items):
        start = row.get('start',row.get('s'))
        next_start = items[pos+1].get('start',items[pos+1].get('s')) if pos+1 < len(items) else until
        end = row.get('end',row.get('e',next_start))
        if start is not None and end is not None and start <= second < end:
            found.append(row)
    return found


def query(args):
    films = read('full-film-study-index.json')['films']
    script_notes = {row['rank']: row for row in read('script-film-notes.json')['films']}
    if args.rank:
        short = next(f for f in films if f['rank'] == args.rank)
        film = read(short['detail'])
        if args.at is not None:
            until = film['duration']
            sec = clock(args.at)
            if sec >= until:
                raise ValueError('时间已到片尾或超出片长')
            audio = next(row for row in read('audio-scenes.json')['films'] if row['rank'] == args.rank)
            pos = int(sec // audio['step_s'])
            values = audio['rows'][pos] if pos < len(audio['rows']) else None
            if values is None and audio['last']['s'] <= sec < audio['last']['e']:
                values = audio['last']['scores']
            note = script_notes.get(args.rank)
            if note and ('start' not in note or not note['start'] <= sec < note['end']):
                note = None
            return {'rank':args.rank,'title':film['title'],'at':sec,
                    'script_to_cut': note,
                    'mixed_audio_classifier_thousandths': dict(zip(
                        ('speech','music','applause','cheering','crowd','silence'), values)) if values else None,
                    'chapter':section(film['chapters'],sec,until),
                    'additional_observation':section(film.get('gaps',[]),sec,until),
                    'window':section(film['windows'],sec,until)}
        return {**(film if args.full else short), 'script_to_cut': script_notes.get(args.rank)}
    terms = args.query.casefold().split()
    hits = []
    for short in films:
        if short['rank'] in args.exclude:
            continue
        film = read(short['detail'])
        matches = []
        for c in sorted(film['chapters'] + film.get('gaps', []), key=lambda row: row['start']):
            chapter_text = as_text(c).casefold()
            if all(term in chapter_text for term in terms):
                matches.append(c)
        script_note = script_notes.get(short['rank'])
        note_match = script_note and all(term in as_text(script_note).casefold() for term in terms)
        if matches or note_match or all(term in as_text(short).casefold() for term in terms):
            hits.append({'rank':short['rank'],'title':short['title'],'matching_chapters':matches[:2],
                         'chapter_count':len(matches),'detail':short['detail'],'script_to_cut':script_note})
    return hits[:args.limit]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    g = parser.add_mutually_exclusive_group(required=True)
    g.add_argument('--rank',type=int,choices=range(1,97),metavar='1..96')
    g.add_argument('--query',help='题名或拉片关键词，例如 手机 圈')
    parser.add_argument('--at',help='查询这一秒的连续窗口及章节')
    parser.add_argument('--full',action='store_true',help='按片号读该片全部章节与窗口')
    parser.add_argument('--exclude',type=int,nargs='*',default=[],help='盲测禁用片号')
    parser.add_argument('--limit',type=int,default=8)
    args=parser.parse_args()
    if not args.rank and (args.full or args.at is not None):
        parser.error('--at 和 --full 需要 --rank')
    if args.rank in args.exclude:
        parser.error('该片已排除')
    if args.limit < 1 or (args.query is not None and not args.query.strip()):
        parser.error('搜索词和结果上限必须有效')
    try:
        print(json.dumps(query(args),ensure_ascii=False,indent=2))
    except ValueError as error:
        parser.error(str(error))
