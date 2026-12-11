#!/usr/bin/env python3
"""Publish a closed turn's explicitly rewritten editorial decisions without paths or raw dialogue."""
import argparse
import hashlib
import json
from pathlib import Path
import re

POLICY = 'panyuefei.reviewed-cloud-summary.v1'
PRIVATE = re.compile(r'(?i)(?:/Users/|/Volumes/|/private/|[A-Z]:\\\\|file://|https?://[^ ]+\?|-----BEGIN [^\n]+PRIVATE KEY|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:api[_ -]?key|access[_ -]?token|password|密码|验证码)\s*[=:：])')


def encode(data):
    return json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False)+'\n'


def checksum(data):
    return hashlib.sha256(encode(data).encode()).hexdigest()


def public_text(value):
    if not isinstance(value,str) or not value.strip() or PRIVATE.search(value):
        raise ValueError('回执摘要有空字段、凭据、地址或本机路径，请单独改写该条')
    return value.strip()


def verify_public(packet):
    data=packet['receipt']
    if set(packet) != {'publication','sha256','receipt'} or set(data) != {
            'format','case','turn','scope','quote','intent','participants','missing_participants',
            'entries','closed_at','outcome'}:
        raise ValueError('云回执含未经审阅的额外字段')
    if (packet.get('publication') != POLICY or packet.get('sha256') != checksum(data)
            or data.get('format') != 'panyuefei.edit-turn-receipt.v1' or not data.get('closed_at')
            or data.get('missing_participants') != [] or data.get('quote') != '作者本轮要求见经核对的工作摘要。'):
        raise ValueError('云包仅接收已收齐并重新摘要的发布回执')
    for key in ('case','turn','intent','scope','outcome'):
        public_text(data[key])
    if any(set(p) != {'role','participant'} for p in data['participants']):
        raise ValueError('回执分工字段无效')
    assigned={(p['role'],p['participant']) for p in data['participants']}
    filled={(e['role'],e['participant']) for e in data['entries']}
    if not assigned or assigned!=filled or len(filled)!=len(data['entries']):
        raise ValueError('摘要须覆盖每位实际参与者')
    for e in data['entries']:
        if set(e) != {'role','participant','event_id','observation','decision','next','candidate','artifacts'}:
            raise ValueError('交接包含未登记字段')
        for key in ('role','participant','observation','next','decision','event_id'):
            public_text(e[key])
        for i,a in enumerate(e['artifacts'],1):
            if (set(a) != {'file','sha256','bytes'} or a['file']!=f'交接产物-{i}' or not re.fullmatch(r'[a-f0-9]{64}',a['sha256'])
                    or type(a['bytes']) is not int or a['bytes']<0):
                raise ValueError('云回执的产物仅保留匿名序号、长度、校验值')


def summarized(packet, summary):
    original=packet['receipt']
    if (packet['sha256']!=checksum(original) or not original.get('closed_at') or
            original.get('missing_participants') or not summary.get('approved_for_private_release') is True):
        raise ValueError('输入需要完整的已结回执及逐项审阅过的本轮摘要')
    entries={(e['role'],e['participant']):e for e in original['entries']}
    # Keep only the last handoff per participant. An earlier revision may have been superseded.
    approved={(e['role'],e['participant']):e for e in summary['entries']}
    declared={(p['role'],p['participant']) for p in original['participants']}
    if declared!=set(approved) or declared!=set(entries) or len(approved)!=len(summary['entries']):
        raise ValueError('摘要的角色和参与者须与已结回执逐一对应')
    data={'format':original['format'],'case':summary['case'],'turn':summary['turn'],'scope':original['scope'],
          'quote':'作者本轮要求见经核对的工作摘要。','intent':summary['intent'],'participants':original['participants'],
          'missing_participants':[],'entries':[], 'closed_at':original['closed_at'],'outcome':summary['outcome']}
    for (role,person),approved_entry in approved.items():
        source=entries[(role,person)]
        ref=hashlib.sha256(source['event_id'].encode()).hexdigest()
        data['entries'].append({'role':role,'participant':person,'event_id':'summary/'+ref,
            'observation':approved_entry['observation'],'next':approved_entry['next'],
            'decision':approved_entry['decision'],'candidate':source.get('candidate',False),
            'artifacts':[{'file':f'交接产物-{i}','bytes':a['bytes'],'sha256':a['sha256']}
                         for i,a in enumerate(source['artifacts'],1)]})
    result={'publication':POLICY,'sha256':checksum(data),'receipt':data}
    verify_public(result)
    return result


if __name__=='__main__':
    cmd=argparse.ArgumentParser(description=__doc__)
    cmd.add_argument('--receipt',type=Path,required=True)
    cmd.add_argument('--summary',type=Path,required=True)
    cmd.add_argument('--out',type=Path,required=True)
    args=cmd.parse_args()
    result=summarized(json.loads(args.receipt.read_text()),json.loads(args.summary.read_text()))
    args.out.parent.mkdir(parents=True,exist_ok=True)
    rendered=encode(result)
    if args.out.exists():
        if args.out.read_text()!=rendered:
            cmd.error('目的地已有不同回执，请先核对轮次')
    else:
        with args.out.open('x',encoding='utf-8') as f: f.write(rendered)
    print(result['sha256'])
