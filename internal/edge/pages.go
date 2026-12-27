package edge

import (
	"fmt"
	htmltpl "html"
	"net/http"
	"strings"
)

const commonPageCSS = `
:root{
  color-scheme:light dark;
  --bg:#f2f5fc;
  --bg-glow:radial-gradient(ellipse 68% 48% at 18% 0%,rgba(37,99,235,0.09),transparent 62%),radial-gradient(ellipse 56% 42% at 86% 6%,rgba(6,182,212,0.08),transparent 60%),radial-gradient(ellipse 52% 40% at 52% 100%,rgba(99,102,241,0.06),transparent 64%);
  --card:rgba(255,255,255,0.88);
  --surface-subtle:#eaf0fa;
  --ink:#0b1224;
  --muted:#4b5a78;
  --line:rgba(37,99,235,0.12);
  --input-bg:rgba(255,255,255,0.96);
  --input-border:rgba(15,23,42,0.16);
  --brand:#2563eb;
  --brand-grad:linear-gradient(180deg,#3b82f6 0%,#2563eb 55%,#1d4ed8 100%);
  --brand-hover:linear-gradient(180deg,#60a5fa 0%,#2563eb 60%,#1d4ed8 100%);
  --on-brand:#ffffff;
  --accent:#06b6d4;
  --accent-ink:#0e7490;
  --focus:#2563eb;
  --ok:#15803d;
  --warn:#b45309;
  --danger:#b91c1c;
  --danger-hover:#991b1b;
  --on-danger:#ffffff;
  --err-bg:rgba(185,28,28,0.05);
  --err-line:rgba(185,28,28,0.22);
  --glass-blur:14px;
  --shadow-card:0 16px 40px -8px rgba(15,23,42,0.10),0 4px 12px rgba(37,99,235,0.06),inset 0 1px 0 rgba(255,255,255,0.96);
  --shadow-btn:0 6px 20px -4px rgba(37,99,235,0.42),0 2px 6px rgba(15,23,42,0.08),inset 0 1px 0 rgba(255,255,255,0.22);
  --ease-out:cubic-bezier(0.23,1,0.32,1);
}
@media(prefers-color-scheme:dark){
  :root{
    --bg:#060913;
    --bg-glow:radial-gradient(ellipse 68% 48% at 18% 0%,rgba(59,130,246,0.14),transparent 62%),radial-gradient(ellipse 56% 42% at 86% 8%,rgba(34,211,238,0.10),transparent 60%),radial-gradient(ellipse 54% 40% at 50% 100%,rgba(99,102,241,0.10),transparent 64%);
    --card:rgba(13,19,36,0.82);
    --surface-subtle:rgba(16,24,45,0.88);
    --ink:#f3f7ff;
    --muted:#94a7c8;
    --line:rgba(96,165,250,0.16);
    --input-bg:rgba(6,9,19,0.78);
    --input-border:rgba(96,165,250,0.22);
    --brand:#3b82f6;
    --brand-grad:linear-gradient(135deg,#3b82f6 0%,#2563eb 55%,#0891b2 100%);
    --brand-hover:linear-gradient(135deg,#60a5fa 0%,#3b82f6 55%,#06b6d4 100%);
    --on-brand:#ffffff;
    --accent:#22d3ee;
    --accent-ink:#67e8f9;
    --focus:#38bdf8;
    --ok:#4ade80;
    --warn:#fbbf24;
    --danger:#f87171;
    --danger-hover:#fca5a5;
    --on-danger:#1a0606;
    --err-bg:rgba(248,113,113,0.10);
    --err-line:rgba(248,113,113,0.28);
    --glass-blur:16px;
    --shadow-card:0 22px 54px -10px rgba(2,6,23,0.72),0 4px 14px rgba(2,6,23,0.44),inset 0 1px 0 rgba(255,255,255,0.10);
    --shadow-btn:0 8px 26px -4px rgba(59,130,246,0.48),inset 0 1px 0 rgba(147,197,253,0.26);
  }
}
*{box-sizing:border-box}
::selection{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--ink)}
html{min-height:100%}
body{
  margin:0;
  min-height:100vh;
  overflow-x:hidden;
  background-color:var(--bg);
  background-image:var(--bg-glow);
  background-attachment:fixed;
  color:var(--ink);
  font:14px/1.68 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif;
  display:flex;
  align-items:center;
  justify-content:center;
  padding:28px 16px;
}
main{
  max-width:440px;
  width:100%;
  background:var(--card);
  -webkit-backdrop-filter:blur(var(--glass-blur));
  backdrop-filter:blur(var(--glass-blur));
  border:1px solid var(--line);
  border-radius:14px;
  padding:32px 28px 24px;
  box-shadow:var(--shadow-card);
  word-break:break-word;
  animation:lk-rise 220ms var(--ease-out) both;
}
.head-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  margin-bottom:20px;
}
.icon-mark{
  width:40px;
  height:40px;
  border-radius:10px;
  display:flex;
  align-items:center;
  justify-content:center;
  background:var(--surface-subtle);
  border:1px solid var(--line);
  color:var(--ink);
  flex-shrink:0;
}
.icon-mark.tone-warn{color:var(--warn)}
.icon-mark.tone-err{color:var(--danger)}
.icon-mark.tone-ok{color:var(--ok)}
.status-pill{
  display:inline-flex;
  align-items:center;
  gap:6px;
  padding:4px 10px;
  border-radius:999px;
  background:var(--input-bg);
  border:1px solid var(--line);
  color:var(--muted);
  font:500 12px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
}
.dot{
  width:6px;
  height:6px;
  border-radius:50%;
  background:var(--muted);
  flex-shrink:0;
}
.dot-ok{background:var(--ok)}
.dot-warn{background:var(--warn)}
.dot-err{background:var(--danger)}
h1{
  font-size:21px;
  font-weight:600;
  margin:0 0 10px;
  line-height:1.32;
  letter-spacing:-0.015em;
  text-wrap:balance;
  color:var(--ink);
}
p{
  margin:0 0 20px;
  color:var(--muted);
  font-size:14px;
  line-height:1.68;
}
.err{
  display:flex;
  align-items:flex-start;
  gap:8px;
  background:var(--err-bg);
  color:var(--danger);
  border:1px solid var(--err-line);
  border-radius:8px;
  padding:10px 12px;
  margin:0 0 16px;
  font-size:13px;
  line-height:1.55;
}
.err svg{flex-shrink:0;margin-top:2px}
label{
  display:block;
  font-size:13px;
  font-weight:500;
  margin-bottom:6px;
  color:var(--ink);
  line-height:1.4;
}
input[type="password"]{
  width:100%;
  min-height:42px;
  padding:9px 12px;
  border:1px solid var(--input-border);
  background:var(--input-bg);
  color:var(--ink);
  border-radius:8px;
  font-size:15px;
  margin-bottom:14px;
  caret-color:var(--accent);
  transition:border-color 160ms var(--ease-out),box-shadow 160ms var(--ease-out);
}
input[type="password"]::placeholder{color:var(--muted);opacity:0.8}
input[type="password"]:focus-visible{
  outline:none;
  border-color:var(--focus);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--focus) 20%,transparent);
}
button{
  width:100%;
  min-height:44px;
  padding:10px 16px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  border:1px solid transparent;
  border-radius:10px;
  background:var(--brand-grad);
  color:var(--on-brand);
  font-size:14px;
  font-weight:500;
  cursor:pointer;
  white-space:nowrap;
  box-shadow:var(--shadow-btn);
  transition:filter 180ms var(--ease-out),background-color 180ms var(--ease-out),transform 160ms var(--ease-out),box-shadow 180ms var(--ease-out);
}
button.btn-burn{
  background:var(--danger);
  color:var(--on-danger);
  box-shadow:0 4px 14px -3px rgba(185,28,28,0.34),inset 0 1px 0 rgba(255,255,255,0.18);
}
@media(hover:hover) and (pointer:fine){
  button:hover{background:var(--brand-hover);transform:translateY(-1px)}
  button.btn-burn:hover{background:var(--danger-hover)}
}
button:active{transform:scale(0.975)}
button:focus-visible,a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.hint{
  font-size:13px;
  color:var(--muted);
  margin:14px 0 0;
  line-height:1.55;
}
.og-meta{
  display:inline-flex;
  align-items:center;
  gap:6px;
  padding:4px 10px;
  border-radius:999px;
  background:var(--input-bg);
  border:1px solid var(--line);
  color:var(--muted);
  font-size:12px;
  line-height:1.4;
}
footer{
  font-size:13px;
  line-height:1.55;
  color:var(--muted);
  border-top:1px solid var(--line);
  padding-top:14px;
  margin-top:24px;
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
a{
  color:var(--accent-ink);
  text-decoration:underline;
  text-underline-offset:3px;
  transition:color 160ms var(--ease-out);
}
@media(hover:hover) and (pointer:fine){a:hover{color:var(--ink)}}
@keyframes lk-rise{
  from{opacity:0.9;transform:translateY(8px)}
  to{opacity:1;transform:translateY(0)}
}
@media(max-width:420px){
  body{padding:20px 14px}
  main{padding:26px 20px 20px;border-radius:12px}
  h1{font-size:19px}
}
@media(prefers-reduced-motion:reduce){
  main{animation:none}
  button:hover,button:active{transform:none}
  button,input[type="password"],a{transition-duration:100ms;transition-property:opacity,color,background-color,border-color}
}
`

func statusBadgeHTML(code int) string {
	tone := ""
	dotTone := ""
	svg := `<circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/>`
	switch code {
	case http.StatusForbidden, http.StatusUnavailableForLegalReasons, http.StatusLocked:
		tone = " tone-err"
		dotTone = " dot-err"
		svg = `<path d="M12 3 4 7v5c0 5 3.4 8.7 8 10 4.6-1.3 8-5 8-10V7l-8-4Z"/><path d="m9.5 9.5 5 5"/><path d="m14.5 9.5-5 5"/>`
	case http.StatusGone, http.StatusNotFound:
		tone = " tone-warn"
		dotTone = " dot-warn"
		svg = `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`
	case http.StatusMisdirectedRequest:
		tone = " tone-warn"
		dotTone = " dot-warn"
		svg = `<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18"/><path d="M12 3a13.5 13.5 0 0 0 0 18"/>`
	case http.StatusServiceUnavailable:
		tone = " tone-warn"
		dotTone = " dot-warn"
		svg = `<path d="M21 12a9 9 0 0 1-15.4 6.4"/><path d="M3 12a9 9 0 0 1 15.4-6.4"/><path d="M18 2v4h-4"/><path d="M6 22v-4h4"/>`
	}
	pill := ""
	if code >= 400 {
		pill = fmt.Sprintf(`<span class="status-pill"><span class="dot%s" aria-hidden="true"></span>HTTP %d</span>`, dotTone, code)
	}
	return fmt.Sprintf(`<div class="head-row"><div class="icon-mark%s" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">%s</svg></div>%s</div>`, tone, svg, pill)
}

func setSafeVisitorHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
}

// setSafeVisitorFormHeaders 用于含同源 <form method="post"> 提交的访客交互页（密码解锁、限次确认、阅后即焚确认）：
// 采用 Referrer-Policy: same-origin 避免 Chromium 同源表单提交发送 Origin: null，
// 同时对外链跳转与状态页仍坚持 no-referrer，严禁放行 Origin: null 或跨站 Origin。
func setSafeVisitorFormHeaders(w http.ResponseWriter) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Referrer-Policy", "same-origin")
}

func (s *Service) renderStatusPage(w http.ResponseWriter, r *http.Request, code int, title, detail string) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	if r.Method == http.MethodHead {
		return
	}
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>%s · Linketic</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>%s</h1>
<p>%s</p>
<footer><span>由 Linketic 提供访问状态提示</span><a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		htmltpl.EscapeString(title),
		commonPageCSS,
		statusBadgeHTML(code),
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(detail),
	)
	_, _ = w.Write([]byte(page))
}

// renderPasswordPage 渲染纯简体中文输密页：绝不包含私密标题、OG 元数据、封面或任何平台 Cookie/脚本。
func (s *Service) renderPasswordPage(w http.ResponseWriter, r *http.Request, code int, challenge, errMsg string) {
	setSafeVisitorFormHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	if r.Method == http.MethodHead {
		return
	}
	errHTML := ""
	if strings.TrimSpace(errMsg) != "" {
		errHTML = fmt.Sprintf(`<div class="err" role="alert"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg><span>%s</span></div>`, htmltpl.EscapeString(errMsg))
	}
	lockHead := `<div class="head-row"><div class="icon-mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/><circle cx="12" cy="16" r="1"/></svg></div><span class="status-pill"><span class="dot dot-warn" aria-hidden="true"></span>访问保护</span></div>`
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>需要访问密码 · Linketic</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>请输入分享者设置的访问密码</h1>
<p>该链接受访问密码保护，验证通过后方可继续访问。授权仅对当前链接短时有效。</p>
%s
<form method="post" action="/_lk/unlock" autocomplete="off">
<input type="hidden" name="challenge" value="%s">
<label for="lk-password">访问密码</label>
<input id="lk-password" name="password" type="password" minlength="1" maxlength="128" required autofocus placeholder="请输入访问密码">
<button type="submit">验证并继续访问</button>
</form>
<p class="hint">输入密码不会消耗访问次数；若忘记密码，请联系分享者获取。</p>
<footer><span>由 Linketic 提供访问保护</span><a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		commonPageCSS,
		lockHead,
		errHTML,
		htmltpl.EscapeString(challenge),
	)
	_, _ = w.Write([]byte(page))
}

// renderConfirmClaimPage 渲染限次访问确认页，防止链接预取或机器人误扣 max_clicks。
func (s *Service) renderConfirmClaimPage(w http.ResponseWriter, r *http.Request, challenge, claimKey string) {
	setSafeVisitorFormHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	shieldHead := `<div class="head-row"><div class="icon-mark tone-ok" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 7v5c0 5 3.4 8.7 8 10 4.6-1.3 8-5 8-10V7l-8-4Z"/><path d="m9 12 2 2 4-4"/></svg></div><span class="status-pill"><span class="dot dot-ok" aria-hidden="true"></span>限次确认</span></div>`
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>确认访问 · Linketic</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>确认继续访问</h1>
<p>该链接设有访问次数上限。为避免浏览器预取或机器人提前消耗次数，请点击下方按钮确认访问。</p>
<form method="post" action="/_lk/claim">
<input type="hidden" name="challenge" value="%s">
<input type="hidden" name="claim_key" value="%s">
<button type="submit">确认访问目标链接</button>
</form>
<footer><span>由 Linketic 提供访问保护</span><a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		commonPageCSS,
		shieldHead,
		htmltpl.EscapeString(challenge),
		htmltpl.EscapeString(claimKey),
	)
	_, _ = w.Write([]byte(page))
}

// renderOGPreviewPage 仅对公开、已审核、非密码保护、非限次的活跃资源向预览机器人返回已批准的 OG 元数据。
func (s *Service) renderOGPreviewPage(w http.ResponseWriter, r *http.Request, og SocialOG) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	title := strings.TrimSpace(og.Title)
	if title == "" {
		title = "分享链接"
	}
	desc := strings.TrimSpace(og.Description)
	metaTags := fmt.Sprintf(`<meta property="og:title" content="%s">`, htmltpl.EscapeString(title))
	if desc != "" {
		metaTags += fmt.Sprintf("\n<meta property=\"og:description\" content=\"%s\">", htmltpl.EscapeString(desc))
	}
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(og.ImageURL)), "https://") ||
		strings.HasPrefix(strings.ToLower(strings.TrimSpace(og.ImageURL)), "http://") {
		metaTags += fmt.Sprintf("\n<meta property=\"og:image\" content=\"%s\">", htmltpl.EscapeString(strings.TrimSpace(og.ImageURL)))
	}
	linkHead := `<div class="head-row"><div class="icon-mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7.1-7.1L11.5 5.3"/><path d="M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7.1 7.1l1.4-1.4"/></svg></div><span class="og-meta"><span class="dot dot-ok" aria-hidden="true"></span>已通过安全审核</span></div>`
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s · Linketic</title>
%s
<style>%s</style>
</head>
<body>
<main>
%s
<h1>%s</h1>
<p>%s</p>
<footer><span>由 Linketic 提供链接预览</span><a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		htmltpl.EscapeString(title),
		metaTags,
		commonPageCSS,
		linkHead,
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(desc),
	)
	_, _ = w.Write([]byte(page))
}

func (s *Service) renderServiceUnavailable(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Retry-After", "3")
	s.renderStatusPage(w, r, http.StatusServiceUnavailable, "服务暂时不可用", "边缘策略同步已超时，为保障访问安全已暂停分发，请稍后重试。")
}
