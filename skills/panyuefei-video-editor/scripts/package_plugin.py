#!/usr/bin/env python3
"""Build the private editor plugin from the maintained skill (no project media or ledger)."""
import argparse
from pathlib import Path
import hashlib
import json
import re
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile

SKILL = Path(__file__).resolve().parents[1]
NAME = 'panyuefei-video-editor'
ROOT_FILES = {'SKILL.md', 'agents/openai.yaml'}
ASSETS = {'assets/author-frame-202612/frame.png', 'assets/author-frame-202612/source-comparison.jpg'}
MOTION_ENGINE = 'assets/motion/three-object-reveal/'
MOTION_FILES = {MOTION_ENGINE + name for name in (
    'render.py', 'Stage.swift', 'camera.metal', 'body.metal', 'office.metal', 'README.md')}
for engine in ('source-quote-focus', 'paired-photo-comparison', 'object-question-opener', 'four-records-one-deal',
               'paper-perspective-number', 'motiongit-tech-explainer', 'motiongit-card-table-shuffle',
               'motiongit-news-desk', 'motiongit-cool-3d-intro', 'motiongit-dark-console', 'motiongit-ai-office-kit'):
    MOTION_FILES.update(f'assets/motion/{engine}/{name}' for name in ('render.py', 'README.md'))

MOTION_FILES.update(f'assets/motion/timeline-evidence-rewind/{name}' for name in (
    'render.py', '尺面.py', '光学台.metal', 'MetalRender.swift', 'README.md',
    'example.json', 'version-example.json'))


MOTION_FILES.update("assets/motion/host-composite/" + n for n in
                    ("render.py", "matte.swift", "README.md", "presets.json"))


def package_files():
    for path in sorted(SKILL.rglob('*')):
        rel = path.relative_to(SKILL)
        if path.is_symlink() or any(part.startswith('.') or part == '__pycache__' for part in rel.parts):
            continue
        if not path.is_file():
            continue
        name = rel.as_posix()
        ok = (name in ROOT_FILES or name in ASSETS or name in MOTION_FILES
              or (rel.parts[0] == 'references' and path.suffix in {'.md', '.json'})
              or (len(rel.parts) == 2 and rel.parts[0] == 'scripts' and path.suffix in {'.py', '.swift'})
              or (len(rel.parts) == 3 and rel.parts[0] == 'roles' and path.name == 'SKILL.md'))
        if ok:
            if rel.parts[:2] == ('references', 'receipts'):
                from cloud_receipt import verify_public
                verify_public(json.loads(path.read_text()))
            yield name, path


def build(version, out, base_manifest=None):
    if not re.fullmatch(r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)', version):
        raise ValueError('provide a release version in X.Y.Z format')
    manifest = {'$schema':'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
                'name': NAME,'version':version,'author':{'name':'潘越飞'},
                'description':'潘越飞的私人剪辑 agent，负责口播、外拍、拉片研究、成片监督和每轮学习。',
                'keywords':['剪辑','帮我剪一下','潘越飞','改片','拉片'],
                'extensions':{'com.openai':{'interface':{'displayName':'剪辑 agent',
                    'shortDescription':'剪口播和外拍，按本人风格拉片、审片和回收经验',
                    'longDescription':'研究完整发布版，从剪辑方案、画面、声音到交付逐项落实，记录实际参与角色对每轮制作的反馈。',
                    'developerName':'潘越飞','category':'Creativity','defaultPrompt':'帮我剪一下这批素材，按我最近的栏目风格出一版。'}}}}
    if base_manifest is not None:
        current = json.loads(base_manifest.read_text())
        if current.get('name') != NAME or current.get('$schema') != manifest['$schema']:
            raise ValueError('云端清单的插件身份与本机包不同')
        previous = current.get('version', '')
        if not re.fullmatch(r'\d+\.\d+\.\d+', previous):
            raise ValueError('未知的云端版本格式')
        if tuple(map(int,version.split('.'))) <= tuple(map(int,previous.split('.'))):
            raise ValueError('发布版本必须高于已读回的版本')
        manifest = dict(current, version=version)
    refs = SKILL / 'references'
    films = json.loads((refs / 'full-film-study-index.json').read_text())['films']
    if sorted(f['rank'] for f in films) != list(range(1,97)):
        raise ValueError('96部完整索引尚未就绪')
    required = {str((refs / film['detail']).relative_to(SKILL)) for film in films}
    required.update(ROOT_FILES | ASSETS | MOTION_FILES | {'references/cloud.md','references/portable-rules.json', 'scripts/editor.py','scripts/handoff.py','references/full-film-study-index.json', 'references/motion-library.json'})
    required.update({
        'references/film-iteration.md', 'references/film-learning-seed.json',
        'scripts/review.py', 'scripts/export_audit.py', 'scripts/visual_audit.py',
        'scripts/music_audit.py', 'scripts/film_learning.py',
        'scripts/talk_workflow.py', 'scripts/talk_matches.py', 'scripts/talk_preview.py',
        'references/studio-workflow.md', 'references/talk-state.md', 'references/talk-matching.md',
    })
    files = dict(package_files())
    missing = required.difference(files)
    if missing:
        raise ValueError(f'包内缺少依赖 {sorted(missing)}')
    if out.exists():
        raise FileExistsError(out)
    # The local workspace includes the viewing library. A standalone plugin has no media catalog.
    catalog_builder = SKILL.parent / '潘谈动效模板库' / '中心资源' / 'build_catalog.py'
    if catalog_builder.is_file():
        refresh = subprocess.run([sys.executable, str(catalog_builder)], stdout=sys.stderr)
        if refresh.returncode:
            print('本机模板中心需重新刷新，页面仍保留上次成功生成的目录。', file=sys.stderr)
    out.parent.mkdir(parents=True,exist_ok=True)
    with ZipFile(out, 'x', compression=ZIP_DEFLATED) as z:
        z.writestr('plugin.json', json.dumps(manifest, ensure_ascii=False, indent=2)+'\n')
        for name,path in files.items():
            z.write(path, 'skills/'+NAME+'/'+name)
    with ZipFile(out) as z:
        if z.testzip() is not None:
            raise ValueError('archive CRC mismatch')
        assert json.loads(z.read('plugin.json')) == manifest
        for name,path in files.items():
            if z.read('skills/'+NAME+'/'+name) != path.read_bytes():
                raise ValueError(f'封包验证时源文件已有变化 {name}')
    print(json.dumps({'archive':str(out.resolve()),'version':version,'skill_files':len(files),'sha256':hashlib.sha256(out.read_bytes()).hexdigest()},ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--version',required=True)
    parser.add_argument('--out',required=True,type=Path)
    parser.add_argument('--base-manifest',type=Path,help='升级时从同一私有账户读回的现行插件清单')
    args = parser.parse_args()
    build(args.version,args.out,args.base_manifest)
