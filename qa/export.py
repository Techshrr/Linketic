"""Regenerate standalone JSON schemas and operation index from OpenAPI."""
from pathlib import Path
import json,yaml,csv
base=Path(__file__).resolve().parents[1]/'contracts'
doc=yaml.safe_load((base/'openapi.yaml').read_text(encoding='utf-8'))
S=doc['components']['schemas']
for n in 'StatsQuery Utm Routing Bio TextPayload CreateResource PatchResource Event Problem Detail RegisterInput LoginResult CompleteUploadInput CreateUploadInput GoogleCredentialInput CheckoutInput Legal CreateDomainInput CreateReportInput'.split():
    needed={}
    def walk(x):
        if isinstance(x,list):
            for v in x:walk(v)
        elif isinstance(x,dict):
            if '$ref' in x:
                k=x['$ref'].split('/')[-1]
                if k not in needed:
                    needed[k]=S[k]
                    walk(S[k])
            for v in x.values():walk(v)
    walk(S[n])
    raw=json.dumps({'$schema':'https://json-schema.org/draft/2020-12/schema','title':n,**S[n],'$defs':needed},indent=2,ensure_ascii=False)
    (base/'schemas'/(n+'.json')).write_bytes((raw.replace('#/components/schemas/','#/$defs/')+'\n').encode())
def get(body):
    return body['content']['application/json']['schema']['$ref'].split('/')[-1]
with (base/'operations.csv').open('w',encoding='utf-8-sig',newline='') as f:
    w=csv.writer(f)
    w.writerow('operationId method path summary permission phase request response'.split())
    for path,methods in doc['paths'].items():
        for method,d in methods.items():
            if method not in ('get','put','post','delete','patch'):continue
            response=next(v for k,v in d['responses'].items() if str(k).startswith('2'))
            w.writerow([d['operationId'],method.upper(),path,d['summary'],d['x-permission'],d['x-phase'],get(d['requestBody']) if 'requestBody' in d else '-',get(response)])
