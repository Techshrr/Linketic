package edge

import (
	"fmt"
	htmltpl "html"
	"net/http"
	"strings"
)

const commonPageCSS = `
:root{--bg:#f4f6fa;--card:#ffffff;--ink:#172033;--muted:#475569;--border:#dce1e9;--input-border:#cbd5e1;--brand:#1649c6;--brand-hover:#123ca8;--err-bg:#fef2f2;--err-ink:#b91c1c;--err-border:#fecaca;--ease-out:cubic-bezier(0.23,1,0.32,1)}
@media(prefers-color-scheme:dark){:root{--bg:#10141c;--card:#171e2a;--ink:#f2f5fa;--muted:#b6c3d6;--border:#2b3547;--input-border:#3b4861;--brand:#a0bbff;--brand-hover:#c2d4ff;--err-bg:#381218;--err-ink:#fecaca;--err-border:#6e2430}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px 14px}
main{max-width:460px;width:100%;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px;box-shadow:0 4px 16px rgba(15,23,42,.08);word-break:break-word}
@media(max-width:390px){main{padding:22px 18px;border-radius:10px}h1{font-size:20px}}
h1{font-size:22px;margin:0 0 12px;line-height:1.35}
p{margin:0 0 18px;color:var(--muted)}
.err{background:var(--err-bg);color:var(--err-ink);border:1px solid var(--err-border);border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:14px}
label{display:block;font-size:14px;font-weight:600;margin-bottom:6px;color:var(--ink)}
input[type="password"]{width:100%;padding:10px 12px;border:1px solid var(--input-border);background:var(--card);color:var(--ink);border-radius:8px;font-size:16px;margin-bottom:16px}
input[type="password"]:focus-visible{outline:2px solid var(--brand);outline-offset:1px;border-color:var(--brand)}
button{width:100%;padding:11px 16px;border:none;border-radius:8px;background:var(--brand);color:#ffffff;font-size:15px;font-weight:600;cursor:pointer;transition:transform 140ms var(--ease-out),background-color 140ms var(--ease-out)}
@media(prefers-color-scheme:dark){button{color:#0f172a}}
@media(hover:hover) and (pointer:fine){button:hover{background:var(--brand-hover)}}
button:active{transform:scale(0.97)}
button:focus-visible,a:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.hint{font-size:13px;color:var(--muted);margin:12px 0 0}
footer{font-size:13px;color:var(--muted);border-top:1px solid var(--border);padding-top:14px;margin-top:20px}
a{color:var(--brand);text-decoration:underline;text-underline-offset:3px}
`

func setSafeVisitorHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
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
<h1>%s</h1>
<p>%s</p>
<footer>由 Linketic 提供访问状态提示 · <a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		htmltpl.EscapeString(title),
		commonPageCSS,
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(detail),
	)
	_, _ = w.Write([]byte(page))
}

// renderPasswordPage 渲染纯简体中文输密页：绝不包含私密标题、OG 元数据、封面或任何平台 Cookie/脚本。
func (s *Service) renderPasswordPage(w http.ResponseWriter, r *http.Request, code int, challenge, errMsg string) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	if r.Method == http.MethodHead {
		return
	}
	errHTML := ""
	if strings.TrimSpace(errMsg) != "" {
		errHTML = fmt.Sprintf(`<div class="err" role="alert">%s</div>`, htmltpl.EscapeString(errMsg))
	}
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
<footer>由 Linketic 提供访问保护 · <a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		commonPageCSS,
		errHTML,
		htmltpl.EscapeString(challenge),
	)
	_, _ = w.Write([]byte(page))
}

// renderConfirmClaimPage 渲染限次访问确认页，防止链接预取或机器人误扣 max_clicks。
func (s *Service) renderConfirmClaimPage(w http.ResponseWriter, r *http.Request, challenge, claimKey string) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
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
<h1>确认继续访问</h1>
<p>该链接设有访问次数上限。为避免浏览器预取或机器人提前消耗次数，请点击下方按钮确认访问。</p>
<form method="post" action="/_lk/claim">
<input type="hidden" name="challenge" value="%s">
<input type="hidden" name="claim_key" value="%s">
<button type="submit">确认访问目标链接</button>
</form>
<footer>由 Linketic 提供访问保护 · <a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		commonPageCSS,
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
<h1>%s</h1>
<p>%s</p>
<footer>由 Linketic 提供链接预览 · <a href="/_lk/report">举报异常链接</a></footer>
</main>
</body>
</html>`,
		htmltpl.EscapeString(title),
		metaTags,
		commonPageCSS,
		htmltpl.EscapeString(title),
		htmltpl.EscapeString(desc),
	)
	_, _ = w.Write([]byte(page))
}

func (s *Service) renderServiceUnavailable(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Retry-After", "3")
	s.renderStatusPage(w, r, http.StatusServiceUnavailable, "服务暂时不可用", "边缘策略同步已超时，为保障访问安全已暂停分发，请稍后重试。")
}
