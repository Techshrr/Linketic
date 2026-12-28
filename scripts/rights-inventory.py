"""生成依赖归属候选目录，或核对已提交清单。扫描过程不执行依赖安装。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
FILES = ['LICENSE', 'COPYRIGHT', 'NOTICE', 'THIRD-PARTY-NOTICES.md',
         'TRADEMARK-POLICY.md', 'COMMERCIAL-LICENSE.md']
INPUTS = ['go.mod', 'go.sum', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json',
          'ops/docker/Dockerfile', 'ops/docker/base/docker-compose.base.yml',
          'docker-compose.yml'] + sorted(p.as_posix() for pat in
          ('apps/*/package.json', 'packages/*/package.json') for p in Path('.').glob(pat))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    return Path(path).read_bytes().replace(b'\r\n', b'\n')


def digest(paths):
    return {str(p): sha(read(p)) for p in paths}


def run(*args):
    exe = shutil.which(args[0])
    if not exe:
        raise SystemExit('工具未安装 ' + args[0])
    return subprocess.check_output([exe, *args[1:]], env=dict(os.environ, GOPROXY='off',
        GOTOOLCHAIN='local', GOWORK='off')).decode('utf-8').strip()


def go_license(text):
    if 'Apache License' in text and 'Version 2.0' in text:
        return 'Apache-2.0'
    if 'Permission is hereby granted' in text:
        return 'MIT'
    if 'Redistribution and use in source and binary forms' in text:
        return 'BSD-3-Clause' if 'Neither' in text else 'BSD-2-Clause'
    return '待核实'


def collect(out):
    import yaml
    locked = yaml.safe_load(read('pnpm-lock.yaml'))['packages']
    rows, texts = [], {}

    def include(d):
        result = []
        for p in sorted(d.iterdir()):
            if not re.fullmatch(r'(?:licen[cs]es?|copying|notices?|copyright)(?:[._-].*)?', p.name, re.I):
                continue
            if not p.is_file() or p.is_symlink():
                continue
            content = '\n'.join(line.rstrip() for line in read(p).decode('utf-8-sig').splitlines()).strip('\n')
            if not content:
                continue
            key = sha(content.encode())
            texts[key] = content
            result.append(p.name + '=' + key)
        return ';'.join(result) or '-'

    mod = json.loads(run('go', 'mod', 'edit', '-json'))
    if mod.get('Replace'):
        raise SystemExit('存在 Go replace，请按实际来源核实后再生成')
    cache = Path(run('go', 'env', 'GOMODCACHE'))
    for m in mod['Require']:
        name, version = m['Path'], m['Version']
        d = cache / (re.sub('[A-Z]', lambda x: '!'+x[0].lower(), name)+'@'+version)
        lic = next(x for x in sorted(d.iterdir()) if x.name.lower() in ('license','license.txt','license.md'))
        rows.append(['go', name, version, '间接' if m.get('Indirect') else '直接',
                     go_license(lic.read_text(encoding='utf8')), include(d)])

    def npm(*opts):
        data = json.loads(run('pnpm', 'licenses', 'list', '--json', *opts))
        found = {}
        for license_id, items in data.items():
            for item in items:
                for path in item['paths']:
                    d = Path(path).resolve()
                    if ROOT/'node_modules' not in d.parents:
                        raise SystemExit('不支持外部 node_modules ' + item['name'])
                    info = json.loads(read(d/'package.json'))
                    key = info['name']+'@'+info['version']
                    if key not in locked:
                        raise SystemExit('未锁定的安装项 '+key)
                    found[key] = (d, license_id)
        return found

    installed, prod = npm(), npm('--prod')
    for key in sorted(locked):
        name, version = key.rsplit('@', 1)
        if key not in installed:
            rows.append(['npm', name, version, '锁定未取样', '待核实', '-'])
            continue
        d, lic = installed[key]
        rows.append(['npm', name, version, '生产依赖图' if key in prod else '开发依赖图', lic, include(d)])
    out.mkdir(parents=True, exist_ok=False)
    rows.sort()
    records = ['生态\t组件\t版本\t范围\t许可标识\t上游文件及规范化全文SHA256']
    for row in rows:
        if any('\t' in field or '\n' in field for field in row):
            raise SystemExit('组件字段包含意外换行或制表符')
        records.append('\t'.join(row))
    (out/'components.tsv').write_bytes(('\n'.join(records)+'\n').encode())
    chunk, n = b'', 1
    for key, value in sorted(texts.items()):
        block = ('===== SHA256 '+key+' =====\n'+value+'\n\n').encode()
        if chunk and len(chunk)+len(block)>350000:
            (out/('texts-%02d.txt'%n)).write_bytes(chunk[:-1])
            n += 1
            chunk = b''
        chunk += block
    if chunk:
        (out/('texts-%02d.txt'%n)).write_bytes(chunk[:-1])
    manifest = {'inputs':digest(INPUTS), 'outputs':{p.name:sha(p.read_bytes()) for p in sorted(out.iterdir())},
                'go':len(mod['Require']), 'npm':len(locked), 'installed':len(installed),
                'texts':len(texts),'missing':sum(r[-1]=='-' and r[3]!='锁定未取样' for r in rows)}
    (out/'inventory.json').write_bytes((json.dumps(manifest, indent=2, ensure_ascii=False)+'\n').encode())
    print('清单生成完成', {k:v for k,v in manifest.items() if isinstance(v,int)})


def verify(folder):
    for name in FILES:
        if Path(name).is_symlink() or not read(name).strip():
            raise SystemExit('权利文件缺失或为空 '+name)
    data = json.loads(read(folder/'inventory.json'))
    if data['inputs'] != digest(INPUTS):
        raise SystemExit('依赖或镜像配置有变更，需复核并重新生成清单')
    if folder.is_symlink() or any(p.is_symlink() or not p.is_file() for p in folder.iterdir()):
        raise SystemExit('许可目录禁止软链接或子目录')
    hashes = {p.name:sha(read(p)) for p in folder.iterdir() if p.name!='inventory.json'}
    if hashes!=data['outputs'] or not all(re.fullmatch(r'components\.tsv|texts-\d+\.txt',k) for k in hashes):
        raise SystemExit('许可索引或上游全文有变更')
    rows = read(folder/'components.tsv').decode().splitlines()[1:]
    if len(rows)!=data['go']+data['npm']:
        raise SystemExit('清单条数不匹配')
    print('清单一致。未取样',data['npm']-data['installed'],'未收集到独立文本',data['missing'],'。仍需核实实际发行物。')


def verify_archive(archive):
    paths = FILES + [p.as_posix() for p in Path('compliance').iterdir()]
    todo = set(paths)
    with tarfile.open(archive, 'r:gz') as tar:
        for member in tar:
            key = member.name.removeprefix('./')
            if key not in paths:
                continue
            if key not in todo or not member.isfile() or member.size>2000000:
                raise SystemExit('异常权利文件 '+key)
            if tar.extractfile(member).read().replace(b'\r\n',b'\n')!=read(key):
                raise SystemExit('发行包内容不一致 '+key)
            todo.remove(key)
    if todo:
        raise SystemExit('发行包缺少权利文件 '+str(sorted(todo)))
    print('发行包附带文件与源码匹配', archive.name, len(paths))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--generate', type=Path, help='生成到新的空路径。依赖 PyYAML、pnpm 和已缓存 Go 模块')
    parser.add_argument('--archive', action='append', type=Path, default=[], help='核对原生或编排 .tar.gz，可重复')
    args = parser.parse_args()
    if args.generate and args.archive:
        parser.error('生成和复核须分别执行')
    if args.generate:
        collect(args.generate)
    else:
        verify(ROOT/'compliance')
        for archive in args.archive:
            verify_archive(archive)
