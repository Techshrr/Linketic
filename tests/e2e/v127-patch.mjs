// 在三个 dist 构建完成后运行。拦截全部网络请求，仅读本地静态资源及合成数据。
import { chromium } from "@playwright/test";
import { resolve, extname, sep } from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
const browser = await chromium.launch({ executablePath: process.env.LK_CHROME || undefined });
const errors = [];
const components = ["core_api", "postgres", "redis", "storage", "worker"].map(key=>({key,name:key,status:"operational"}));
async function open(app, route, width=1360, failure=false) {
  const dir = resolve("apps",app,"dist");
  const page = await browser.newPage({ viewport: {width,height:860} });
  page.on("pageerror", e=>errors.push(String(e)));
  let verified=false, meCount=0;
  if(app==="dashboard") await page.addInitScript(()=>{
    if(location.pathname==="/register") sessionStorage.setItem("lk_pending_email_verify_v1",JSON.stringify({watchToken:"test-local",emailMasked:"ab***@linketic.test",createdAt:Date.now()}));
  });
  await page.route("**/*",async r=>{
    const {hostname,pathname:p}=new URL(r.request().url());
    if(hostname!=="local.test") return r.abort();
    const json=(body,status=200)=>r.fulfill({status,json:body});
    if(p==="/staff/auth/bootstrap")return json({authenticated:true,csrf:"sc",role:"super_admin",staff:{id:"s",label:"管理员",role:"super_admin"}});
    if(p==="/api/v1/staff/settings/legal") return json({variables:{version:"v1.0"},render_variables:{operator:"云端团队",support:"ops@linketic.test"},published_warnings:{terms:"v1.0 · 示例邮箱"},docs:[{title:"服务条款",slug:"terms",markdown:"{{operator}} · {{version}} · {{support}}",version:"v1.2",published:true}]});
    if(p==="/api/v1/status")return json({overall:"operational",version:"1.2.7",components:failure?[]:components,domains:[]});
    if(p==="/api/v1/auth/bootstrap")return json({csrf:"test",authenticated:verified});
    if(p==="/api/v1/auth/email/verify-status"){
      if(verified)return json({status:"expired"});
      verified=true;return json({status:"verified",csrf:"verified-local"});
    }
    if(p==="/api/v1/me"){
      if(failure&&meCount++===0)return json({detail:"短暂不可用"},503);
      return json({id:"u",email:"ab@linketic.test",display_name:"用户",state:"active"});
    }
    if(p==="/api/v1/workspaces")return json({items:[{id:"w",slug:"sample",name:"测试空间",role:"owner",tier:"free",region:"global"}]});
    if(p.startsWith("/api/")||p.startsWith("/staff/"))return json({items:[]});
    let file=resolve(dir,"."+p);
    if(file!==dir && !file.startsWith(dir+sep))return r.abort();
    if(r.request().isNavigationRequest())file=app==="web" ? (p==="/404" ? resolve(dir,"404.html") : resolve(file,"index.html")) : resolve(dir,"index.html");
    if(!fs.existsSync(file)||!fs.statSync(file).isFile())return r.fulfill({status:404,body:""});
    return r.fulfill({path:file,contentType:({".js":"text/javascript",".css":"text/css",".html":"text/html; charset=utf-8"})[extname(file)]});
  });
  await page.goto("https://local.test"+route);
  page.setDefaultTimeout(6500);
  return page;
}
try {
  for(const fail of [false,true]){
    const p=await open("dashboard","/register",390,fail);
    await p.waitForURL(/\/w\/sample/, {timeout:7500}).catch(()=>{});
    console.log("激活同步",fail ? "会话短暂不可用" : "正常",p.url());
    assert.match(p.url(),/\/w\/sample/);
    assert.equal(await p.evaluate(()=>sessionStorage.getItem("lk_pending_email_verify_v1")),null);
    await p.close();
  }
  for(const width of [1440,390]){
    const p=await open("web","/status",width);
    await p.getByText("5 / 5",{exact:true}).waitFor();
    assert.equal(await p.locator('[aria-labelledby="status-components-heading"] .gatus-card').count(),5);
    assert.equal(await p.locator('[aria-labelledby="status-components-heading"] .gatus-card').getByText("正常",{exact:true}).count(),5);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await p.close();
    const a=await open("admin","/settings/legal",width);
    await a.getByText("9 份法律文档编辑").click();
    const preview=a.locator(".adm-legal-preview");
    await preview.getByText("云端团队 · v1.2 · ops@linketic.test").waitFor();
    await a.getByText("官网已发布版本仍有待处理内容").waitFor();
    await a.locator("textarea").fill("请联系 support@example.com");
    assert.equal(await a.getByRole("button",{name:"保存并发布"}).isEnabled(),false);
    assert.ok(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await a.close();console.log("状态及法律编辑器通过",width);
  }
  const p=await open("web","/status",390,true);
  await p.getByText("状态暂不可用",{exact:true}).first().waitFor();
  assert.equal(await p.getByText("正常运行",{exact:true}).count(),0);
  await p.close();
  if (process.argv.includes("--all")) {
    const paths=fs.readdirSync("apps/web/dist",{recursive:true})
      .filter(file=>file.endsWith(".html"))
      .map(file=>"/"+file.replace(/index\.html$|\.html$/,""));
    assert.ok(paths.length>0);
    for (const width of [390,1440]) {
      for (const path of paths) {
        const page=await open("web",path,width);
        await page.waitForFunction(() => [...document.links].some(a=>a.hostname==="app.local.test"));
        await page.waitForLoadState("networkidle");
        const result=await page.evaluate(()=>({
          overflow:document.documentElement.scrollWidth>innerWidth,
          missingTitle:!document.title.trim(),
          wrongAppOrigin:[...document.links].some(a=>a.hostname===location.hostname &&
            ["/register","/login","/tickets"].includes(a.pathname)),
        }));
        assert.deepEqual(result,{overflow:false,missingTitle:false,wrongAppOrigin:false},width+" "+path);
        await page.close();
      }
      console.log("官网全页通过",width,paths.length);
    }
  }
  assert.deepEqual(errors,[]);
  console.log("异常数据状态通过，无页面异常");
} finally {await browser.close();}
