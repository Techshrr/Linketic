"""Offline checks after installation. No network credentials, servers or persistent writes."""
from pathlib import Path
import sys,json,yaml,re,csv
from datetime import datetime
from jsonschema import Draft202012Validator as Schema, FormatChecker
from openapi_spec_validator import validate
root=Path(__file__).resolve().parents[1]
def read(p):return (root/p).read_text(encoding='utf-8-sig')
def load(p):return json.loads(read(p))
spec=yaml.safe_load(read('contracts/openapi.yaml'))
validate(spec)
ops={d['operationId']:(m.upper(),p,d['x-permission']) for p,methods in spec['paths'].items() for m,d in methods.items()}
rows=list(csv.DictReader(read('contracts/operations.csv').splitlines()))
assert len(ops)==len(rows) and all(ops[r['operationId']]==(r['method'],r['path'],r['permission']) for r in rows)
schemas={}
for p in (root/'contracts/schemas').glob('*.json'):
 d=load(p);Schema.check_schema(d)
 for k,v in [(p.stem,{k:v for k,v in d.items() if k not in ['$schema','$defs','title']})]+list(d['$defs'].items()):
  assert json.loads(json.dumps(v).replace('#/$defs/','#/components/schemas/'))==spec['components']['schemas'][k],k
 schemas[p.stem]=Schema(d,format_checker=FormatChecker())
def rule(d):
 if d.get('active_from') and d.get('expires_at') and datetime.fromisoformat(d['active_from'])>=datetime.fromisoformat(d['expires_at']):return False
 if d.get('slug') in ('admin','api','login','register','abuse','robots','status','help','auth','assets','support','billing','logout'):return False
 ab=d.get('routing_rules',d).get('ab_testing',{})
 if ab.get('enabled'):
  vs=ab['variants']
  if sum(v['weight'] for v in vs)!=100 or len(set(v['key'] for v in vs))!=len(vs):return False
 if (d.get('content_payload') or {}).get('burn') and d.get('max_clicks')!=1:return False
 if d.get('method') in ('alipay','wechat_pay') and d.get('mode')=='recurring':return False
 return True
cases=load('qa/contract-cases.json')
for t in cases:
 x=t['input'];valid=schemas[t['schema']].is_valid(x)
 assert valid==t['valid_schema'] and (valid and rule(x))==t['valid_rules'],t
for p in (root/'contracts/examples').glob('*.json'):
 key='CreateResource' if p.name.startswith('create-') else 'Detail' if p.name.startswith('detail-') else 'Problem'
 schemas[key].validate(load(p))
for p in (root/'product').rglob('*.json'):load(p)
print(f'PASS {len(ops)} operations, {len(schemas)} standalone schemas, {len(cases)} cases, examples and product JSON')

mail=load('product/mail/catalog.json')
layout_html=read('product/mail/layout.html')
layout_txt=read('product/mail/layout.txt')
import html
from html.parser import HTMLParser
assert len(mail)==49 and 'lang="zh-CN"' in layout_html
assert 'locale' not in json.dumps(spec) and 'locale' not in read('db/postgres/001_core.sql')
assert 'language' not in load('product/ui/icons.json')['mapping']
for key,item in mail.items():
 assert set(item)=={'category','action','variables','subject','body','cta'},key
 loc={k:item[k] for k in ('subject','body','cta')}
 assert all(re.search('[一-鿿]',v) for v in loc.values()),key
 names=set(re.findall(r'{([a-z_]+)}',loc['body']+loc['subject']))
 assert names==set(item['variables']),key
 ctx={n:'测试 & <test>' for n in names}
 vals={k:v.format(**ctx) for k,v in loc.items()}
 vals.update(preheader=vals['subject'],brand='Linketic',category_label='账号服务',action_url='https://app.example.test/action',support_url='https://www.example.test/help',support_label='联系支持',footer='此邮件由系统发送，请勿直接回复')
 for layout in [layout_html,layout_txt]:
  rendered=re.sub(r'{{([a-z_]+)}}',lambda m:html.escape(vals[m[1]]) if layout==layout_html else vals[m[1]],layout)
  assert '{{' not in rendered and '}}' not in rendered
  if layout==layout_html:
   assert '<test>' not in rendered
   HTMLParser().feed(rendered)
policies=[p for p in (root/'product/legal').glob('*.md') if p.name!='README.md']
assert len(policies)==9
for p in policies:
 body=read(p)
 assert len(re.findall('[一-鿿]',body))>=100 and not re.search('^## [A-Za-z]',body,re.M),p
 row=next(line for line in read('README.md').splitlines() if 'product/legal/'+p.name in line)
 assert set(re.findall(r'{{([a-z_]+)}}',body))==set(row.split('|')[2].strip().split('、')),p
plans=load('product/plans.json')
seed=read('db/postgres/002_plans.sql')
for plan in plans:
 assert plan['id'] in seed and json.dumps(plan['limits']) in seed and json.dumps(plan['prices']) in seed
for p in (root/'docs').glob('*.md'):
 assert len(read(p))>300
print(f'PASS {len(mail)} Chinese messages, HTML/text interpolation, legal tokens, plan seed')
