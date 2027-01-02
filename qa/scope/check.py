"""离线核验清单与证据；不联网，不执行外部命令。Python 3.9+。"""
import argparse, collections, csv, hashlib, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
EXPECTED = {'features.csv':70,'api.csv':255,'acceptance.csv':68,
            'chapters.csv':26,'origins.csv':31,'themes.csv':21}
STATES = ['待核','开发中','待复验','待实机','阻塞','通过']

def unique(pairs):
    out={}
    for k,v in pairs:
        if k in out:
            raise ValueError('重复键 '+k)
        out[k]=v
    return out

def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'),object_pairs_hook=unique)

def require(ok, msg):
    if not ok:
        raise ValueError(msg)

def run():
    ap=argparse.ArgumentParser()
    ap.add_argument('--final',action='store_true')
    ap.add_argument('--pending',action='store_true')
    ap.add_argument('--progress',type=Path,default=ROOT/'progress.json')
    args=ap.parse_args()
    baseline=read_json(ROOT/'baseline.json')
    require(set(baseline)==set(EXPECTED),'基线目录不全')
    tasks={}
    for name,expected in EXPECTED.items():
        file=ROOT/'matrix'/name
        digest=hashlib.sha256(file.read_bytes().replace(b'\r\n',b'\n')).hexdigest()
        require(digest==baseline[name],name+' 基线变化，新增项请写入 additions')
        with file.open(encoding='utf-8-sig',newline='') as f:
            rows=list(csv.reader(f))[1:]
        require(len(rows)==expected,name+' 数量有误')
        for row in rows:
            k=row[0]
            require(k and k not in tasks,'重复或缺失编号 '+k)
            tasks[k]=name
    p=read_json(args.progress)
    require(set(p)=={'additions','records'},'请保留 additions 与 records')
    for k,desc in p['additions'].items():
        require(re.fullmatch(r'N[0-9]{3,}',k) and isinstance(desc,str) and desc.strip(),'新增条目错误 '+k)
        tasks[k]='新增'
    records=p['records']
    require(isinstance(records,dict) and not set(records).difference(tasks),'记录中含未登记编号')
    pending=[];counts=collections.defaultdict(collections.Counter)
    for k,name in tasks.items():
        r=records.get(k,{})
        require(isinstance(r,dict),k+' 记录格式错误')
        state=r.get('state','待核')
        require(state in STATES,k+' 状态错误')
        counts[name][state]+=1
        if state!='通过':
            if state in ('待实机','阻塞'):
                require(isinstance(r.get('next'),str) and r['next'].strip(),k+' 缺依赖及下一步')
            pending.append((k,state))
            continue
        for key in ('sha','test','result','reviewer','evidence'):
            val=r.get(key)
            require(isinstance(val,str) and val.strip().lower() not in ('','-','todo','待定','待补','n/a','skip','示例'), k+' 缺 '+key)
        require(re.fullmatch('[0-9a-f]{40}',r['sha']) is not None,k+' 缺完整提交 SHA')
        base=args.progress.resolve().parent
        proof=(base/r['evidence']).resolve()
        require(proof.is_relative_to(base) and proof.is_file() and proof.suffix.lower() in {'.md','.txt','.log','.json','.csv'},k+' 证据文件缺失或不在进度目录下')
        body=proof.read_text(encoding='utf-8-sig')
        require(r['sha'] in body and re.search(r'(?<![\w-])'+re.escape(k)+r'(?![\w-])',body),k+' 证据不含独立编号与提交 SHA')
    for name,c in counts.items():
        print(name,' '.join(s+'='+str(c[s]) for s in STATES if c[s]))
    print(f'共 {len(tasks)} 项，证据记录齐全 {len(tasks)-len(pending)} 项，未结 {len(pending)} 项')
    if args.pending:
        for k,s in pending:
            print(k,s)
    if pending and args.final:
        print('尚未完成全量验收。',file=sys.stderr)
        return 1
    return 0

if __name__=='__main__':
    try:
        sys.exit(run())
    except (ValueError,KeyError,OSError,TypeError,AttributeError,IndexError,csv.Error) as exc:
        print('校验失败',exc,file=sys.stderr)
        sys.exit(2)
