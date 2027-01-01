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
  --bg:#f4f5f7;
  --card:#ffffff;
  --surface-subtle:#f3f4f6;
  --ink:#111827;
  --muted:#6b7280;
  --line:#e5e7eb;
  --input-bg:#ffffff;
  --input-border:#d1d5db;
  --brand:#111827;
  --brand-hover:#1f2937;
  --on-brand:#ffffff;
  --link:#2563eb;
  --focus:#2563eb;
  --ok:#15803d;
  --warn:#b45309;
  --danger:#dc2626;
  --danger-hover:#b91c1c;
  --on-danger:#ffffff;
  --err-bg:#fef2f2;
  --err-line:#fecaca;
  --shadow-card:0 1px 3px rgba(17,24,39,0.06),0 1px 2px rgba(17,24,39,0.04);
  --ease-out:cubic-bezier(0.23,1,0.32,1);
}
.brand-logo-wrap{display:inline-flex;align-items:center;gap:8px;font-weight:600;color:var(--ink)}
.brand-logo-img{height:18px;width:auto;max-width:110px;display:block;border-radius:3px}
.brand-logo-dark{display:none}
@media(prefers-color-scheme:dark){
  .brand-logo-light{display:none}
  .brand-logo-dark{display:block}
  .brand-fallback-dark{display:none}
  :root{
    --bg:#08090A;
    --card:#111318;
    --surface-subtle:#171A21;
    --ink:#f3f4f6;
    --muted:#9ca3af;
    --line:rgba(255,255,255,0.08);
    --input-bg:#0d1015;
    --input-border:rgba(255,255,255,0.12);
    --brand:#3b82f6;
    --brand-hover:#60a5fa;
    --on-brand:#ffffff;
    --link:#93c5fd;
    --focus:#60a5fa;
    --ok:#4ade80;
    --warn:#fbbf24;
    --danger:#f87171;
    --burn-bg:#dc2626;
    --danger-hover:#ef4444;
    --on-danger:#ffffff;
    --err-bg:rgba(239,68,68,0.10);
    --err-line:rgba(248,113,113,0.24);
    --shadow-card:inset 0 1px 0 rgba(255,255,255,0.06),0 18px 40px rgba(0,0,0,0.45);
  }
}
*{box-sizing:border-box}
::selection{background:color-mix(in srgb,var(--focus) 16%,transparent);color:var(--ink)}
html{min-height:100%}
body{
  margin:0;
  min-height:100vh;
  overflow-x:hidden;
  background-color:var(--bg);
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
  border:1px solid var(--line);
  border-radius:10px;
  padding:32px 28px 24px;
  box-shadow:var(--shadow-card);
  word-break:break-word;
  animation:lk-rise 180ms var(--ease-out) both;
}
.head-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  margin-bottom:20px;
}
.icon-mark{
  width:38px;
  height:38px;
  border-radius:8px;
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
  background:var(--surface-subtle);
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
  font-size:20px;
  font-weight:600;
  margin:0 0 10px;
  line-height:1.35;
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
  caret-color:var(--focus);
  transition:border-color 150ms var(--ease-out),box-shadow 150ms var(--ease-out);
}
input[type="password"]::placeholder{color:var(--muted);opacity:0.8}
input[type="password"]:focus-visible{
  outline:none;
  border-color:var(--focus);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--focus) 18%,transparent);
}
button{
  width:100%;
  min-height:42px;
  padding:10px 16px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  border:1px solid transparent;
  border-radius:8px;
  background:var(--brand);
  color:var(--on-brand);
  font-size:14px;
  font-weight:600;
  cursor:pointer;
  white-space:nowrap;
  transition:background-color 150ms var(--ease-out),transform 140ms var(--ease-out);
}
button.btn-burn{
  background:var(--burn-bg,var(--danger));
  color:var(--on-danger);
}
@media(hover:hover) and (pointer:fine){
  button:hover{background:var(--brand-hover)}
  button.btn-burn:hover{background:var(--danger-hover)}
}
button:active{transform:scale(0.985)}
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
  background:var(--surface-subtle);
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
  color:var(--link);
  text-decoration:underline;
  text-underline-offset:3px;
  transition:color 150ms var(--ease-out);
}
@media(hover:hover) and (pointer:fine){a:hover{color:var(--ink)}}
@keyframes lk-rise{
  from{opacity:0.92;transform:translateY(6px)}
  to{opacity:1;transform:translateY(0)}
}
@media(max-width:420px){
  body{padding:20px 14px}
  main{padding:26px 20px 20px}
  h1{font-size:19px}
}
@media(prefers-reduced-motion:reduce){
  main{animation:none}
  button:active{transform:none}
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

func isSafeLogoURL(raw string) bool {
	u := strings.TrimSpace(raw)
	if u == "" || strings.ContainsAny(u, "\\ \t\r\n") {
		return false
	}
	if strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://") {
		return true
	}
	// 兼容空 WEB_ORIGIN 场景下的受控品牌资源相对路径
	if strings.HasPrefix(u, "/brand-assets/") && !strings.Contains(u, "..") && !strings.HasPrefix(u, "//") {
		return true
	}
	return false
}

func (s *Service) faviconLinkHTML(r *http.Request) string {
	if s.BrandFaviconProvider == nil {
		return ""
	}
	fav := strings.TrimSpace(s.BrandFaviconProvider(r.Context()))
	if !isSafeLogoURL(fav) {
		return ""
	}
	return fmt.Sprintf(`<link rel="icon" href="%s">`+"\n", htmltpl.EscapeString(fav))
}

func (s *Service) brandName(r *http.Request) string {
	if s.BrandNameProvider != nil {
		if b := strings.TrimSpace(s.BrandNameProvider(r.Context())); b != "" {
			return b
		}
	}
	if b := strings.TrimSpace(s.Config.BrandName); b != "" {
		return b
	}
	return "Linketic"
}

func (s *Service) footerBrandHTML(r *http.Request) string {
	brand := s.brandName(r)
	escapedBrand := htmltpl.EscapeString(brand)
	if s.BrandLogoPairProvider != nil {
		lightURL, darkURL := s.BrandLogoPairProvider(r.Context())
		hasLight := isSafeLogoURL(lightURL)
		hasDark := isSafeLogoURL(darkURL)
		if hasLight && hasDark {
			return fmt.Sprintf(`<span class="brand-logo-wrap"><img class="brand-logo-img brand-logo-light" src="%s" alt="%s" referrerpolicy="no-referrer"><img class="brand-logo-img brand-logo-dark" src="%s" alt="%s" referrerpolicy="no-referrer"></span>`,
				htmltpl.EscapeString(strings.TrimSpace(lightURL)), escapedBrand,
				htmltpl.EscapeString(strings.TrimSpace(darkURL)), escapedBrand)
		}
		if hasLight {
			return fmt.Sprintf(`<span class="brand-logo-wrap"><img class="brand-logo-img" src="%s" alt="%s" referrerpolicy="no-referrer"></span>`,
				htmltpl.EscapeString(strings.TrimSpace(lightURL)), escapedBrand)
		}
		if hasDark {
			// 仅有深色模式白色 Logo 时，浅色页回落文字标，深色页展示深色模式 Logo
			return fmt.Sprintf(`<span class="brand-logo-wrap"><span class="brand-fallback-dark">%s</span><img class="brand-logo-img brand-logo-dark" src="%s" alt="%s" referrerpolicy="no-referrer"></span>`,
				escapedBrand, htmltpl.EscapeString(strings.TrimSpace(darkURL)), escapedBrand)
		}
	}
	if s.BrandLogoProvider != nil {
		if logo := strings.TrimSpace(s.BrandLogoProvider(r.Context())); isSafeLogoURL(logo) {
			return fmt.Sprintf(`<span class="brand-logo-wrap"><img class="brand-logo-img" src="%s" alt="%s" referrerpolicy="no-referrer"></span>`, htmltpl.EscapeString(logo), escapedBrand)
		}
	}
	return `<span>` + escapedBrand + `</span>`
}

func setSafeVisitorHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: http:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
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
%s<title>%s · %s</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>%s</h1>
<p>%s</p>
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`,
		s.faviconLinkHTML(r),
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(s.brandName(r)),
		commonPageCSS,
		statusBadgeHTML(code),
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(detail),
		s.footerBrandHTML(r),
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
%s<title>需要访问密码 · %s</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>请输入分享者设置的访问密码</h1>
<p>此链接已开启密码保护，验证通过后即可继续访问。</p>
%s
<form method="post" action="/_lk/unlock" autocomplete="off">
<input type="hidden" name="challenge" value="%s">
<label for="lk-password">访问密码</label>
<input id="lk-password" name="password" type="password" minlength="1" maxlength="128" required autofocus placeholder="请输入访问密码">
<button type="submit">继续访问</button>
</form>
<p class="hint">输入密码不会消耗访问次数，如忘记密码请联系分享者。</p>
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`,
		s.faviconLinkHTML(r),
		htmltpl.EscapeString(s.brandName(r)),
		commonPageCSS,
		lockHead,
		errHTML,
		htmltpl.EscapeString(challenge),
		s.footerBrandHTML(r),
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
%s<title>确认访问 · %s</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>确认继续访问</h1>
<p>此链接设置了访问次数上限，请点击下方按钮继续，以避免自动预加载提前消耗次数。</p>
<form method="post" action="/_lk/claim">
<input type="hidden" name="challenge" value="%s">
<input type="hidden" name="claim_key" value="%s">
<button type="submit">继续访问</button>
</form>
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`,
		s.faviconLinkHTML(r),
		htmltpl.EscapeString(s.brandName(r)),
		commonPageCSS,
		shieldHead,
		htmltpl.EscapeString(challenge),
		htmltpl.EscapeString(claimKey),
		s.footerBrandHTML(r),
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
	linkHead := `<div class="head-row"><div class="icon-mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7.1-7.1L11.5 5.3"/><path d="M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7.1 7.1l1.4-1.4"/></svg></div><span class="og-meta"><span class="dot dot-ok" aria-hidden="true"></span>已通过安全检查</span></div>`
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
%s<title>%s · %s</title>
%s
<style>%s</style>
</head>
<body>
<main>
%s
<h1>%s</h1>
<p>%s</p>
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`,
		s.faviconLinkHTML(r),
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(s.brandName(r)),
		metaTags,
		commonPageCSS,
		linkHead,
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(desc),
		s.footerBrandHTML(r),
	)
	_, _ = w.Write([]byte(page))
}

func (s *Service) renderServiceUnavailable(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Retry-After", "3")
	s.renderStatusPage(w, r, http.StatusServiceUnavailable, "服务暂时不可用", "服务正在同步状态，请稍后再试。")
}
