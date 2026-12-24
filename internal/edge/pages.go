package edge

import (
	"fmt"
	htmltpl "html"
	"net/http"
	"strings"
)

const commonPageCSS = `
body{margin:0;background:#f4f6fa;color:#172033;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
main{max-width:460px;width:100%;background:#fff;border:1px solid #dce1e9;border-radius:12px;padding:32px;box-shadow:0 4px 16px rgba(15,23,42,.05)}
h1{font-size:22px;margin:0 0 12px}
p{margin:0 0 18px;color:#475569}
.err{background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:14px}
label{display:block;font-size:14px;font-weight:600;margin-bottom:6px;color:#1e293b}
input[type="password"]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:16px;margin-bottom:16px}
input[type="password"]:focus{outline:2px solid #2563eb;outline-offset:1px;border-color:#2563eb}
button{width:100%;padding:11px 16px;border:none;border-radius:8px;background:#1649c6;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:hover{background:#123ca8}
.hint{font-size:13px;color:#64748b;margin:12px 0 0}
footer{font-size:13px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:14px;margin-top:20px}
a{color:#1649c6;text-decoration:none}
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
