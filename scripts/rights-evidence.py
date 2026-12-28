"""在仓库外创建私有证据快照。仅使用 Git 已提交对象，脱机检验完整性和可恢复性。"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
NAMES = {'source.bundle', 'commits.tsv', 'snapshot.json', 'tracked.txt'}
ENV = {k: v for k,v in os.environ.items() if not k.startswith('GIT_')}
ENV.update(GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0', GIT_NO_LAZY_FETCH='1')


def git(*args, cwd=None):
    return subprocess.check_output(['git','-C',str(cwd or ROOT),*args],env=ENV)


def val(*args, cwd=None):
    return git(*args,cwd=cwd).decode('utf8').strip()


def checksum(p):
    h = hashlib.sha256()
    with p.open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):
            h.update(block)
    return h.hexdigest()


def inventory(folder):
    return ''.join(checksum(folder/name)+'  '+name+'\n' for name in sorted(NAMES)).encode()


def exports(where, ref):
    return {'commits.tsv':git('log','--topo-order','--format=%H%x09%T%x09%P%x09%aI%x09%cI',ref,cwd=where),
            'tracked.txt':git('-c','core.quotePath=true','ls-tree','-r',ref,cwd=where)}


def verify(folder):
    if {p.name for p in folder.iterdir()}!=NAMES|{'SHA256SUMS'} or any(
            p.is_symlink() or not p.is_file() for p in folder.iterdir()):
        raise SystemExit('证据目录成员不符')
    if inventory(folder)!=(folder/'SHA256SUMS').read_bytes():
        raise SystemExit('证据摘要不符，请保留现场并核对独立副本')
    info=json.loads((folder/'snapshot.json').read_bytes())
    bundle=str(folder/'source.bundle')
    with TemporaryDirectory(prefix='lk-verify-') as tmp:
        git('init','--bare','-q',cwd=tmp)
        git('bundle','verify',bundle,cwd=tmp)
        git('fetch','--quiet','--no-tags',bundle,'HEAD:refs/heads/restore',
            'refs/tags/*:refs/tags/*',cwd=tmp)
        git('fsck','--full','--no-dangling',cwd=tmp)
        ref='refs/heads/restore'
        if val('rev-parse',ref,cwd=tmp)!=info['commit'] or val(
            'rev-parse',ref+'^{tree}',cwd=tmp)!=info['tree']:
            raise SystemExit('恢复的提交或树不符')
        if val('for-each-ref','--format=%(objectname) %(refname)','refs/tags',cwd=tmp).splitlines()!=info['tags']:
            raise SystemExit('恢复的标签不符')
        for name,data in exports(tmp,ref).items():
            if (folder/name).read_bytes()!=data:
                raise SystemExit('恢复比对失败 '+name)
    print('恢复检验通过',info['commit'],'标签',len(info['tags']),'摘要清单 SHA256',checksum(folder/'SHA256SUMS'))


def create(folder):
    if val('rev-parse','--is-shallow-repository')!='false':
        raise SystemExit('请使用完整克隆')
    if val('status','--porcelain','--untracked-files=normal'):
        raise SystemExit('工作树不干净，先保护改动；本工具不会提交、重置或清理')
    commit=val('rev-parse','HEAD')
    tags=val('for-each-ref','--merged='+commit,'--format=%(objectname) %(refname)','refs/tags').splitlines()
    info={'commit':commit, 'tree':val('rev-parse',commit+'^{tree}'),
          'version':val('show',commit+':VERSION'), 'tags':tags,
          'captured_utc':datetime.now(timezone.utc).isoformat(),
          'scope':'HEAD 与可达历史及已合入标签；不含工作树、远程配置、未提交材料或平台元数据'}
    folder.mkdir(mode=0o700,parents=True,exist_ok=False)
    git('bundle','create',str(folder/'source.bundle'),'HEAD',*[s.split(' ',1)[1] for s in tags])
    for name,data in exports(ROOT,commit).items():
        (folder/name).write_bytes(data)
    (folder/'snapshot.json').write_bytes((json.dumps(info,ensure_ascii=False,indent=2)+'\n').encode())
    (folder/'SHA256SUMS').write_bytes(inventory(folder))
    verify(folder)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--out',type=Path,help='仓库外全新私有目录')
    mode.add_argument('--verify',type=Path,help='复核已存目录')
    parser.add_argument('--repo',type=Path,help='显式指定 Linketic 仓库根目录，支持应用补丁前留存')
    args=parser.parse_args()
    if args.repo:
        ROOT=args.repo.resolve()
    if args.out and (Path(val('rev-parse','--show-toplevel')).resolve()!=ROOT or 'module github.com/linketic/linketic' not in val('show','HEAD:go.mod').splitlines()):
        raise SystemExit('不是 Linketic 仓库根目录')
    os.umask(0o077)
    dest=(args.out or args.verify).resolve()
    if dest==ROOT or ROOT in dest.parents:
        raise SystemExit('证据只允许放在仓库外')
    if args.out:
        create(dest)
    else:
        verify(dest)
