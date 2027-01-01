package edge

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	htmltpl "html"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
)

// TextPayload 对应 resources.payload（kind='text'，见 #86/#89 与 docs/11-text.md）。
type TextPayload struct {
	Format    string `json:"format"` // plain | markdown | code | json
	Language  string `json:"language,omitempty"`
	Editable  bool   `json:"editable"`
	Burn      bool   `json:"burn"`
	Consumed  bool   `json:"consumed"`
	CipherB64 string `json:"cipher_b64,omitempty"`
}

func parseTextPayload(raw []byte) TextPayload {
	if len(raw) == 0 {
		return TextPayload{Format: "plain"}
	}
	var tp TextPayload
	if err := json.Unmarshal(raw, &tp); err != nil {
		return TextPayload{Format: "plain"}
	}
	switch tp.Format {
	case "plain", "markdown", "code", "json":
	default:
		tp.Format = "plain"
	}
	return tp
}

// decryptTextContent 使用统一 AAD `"text:" + workspace_id + ":" + resource_id` 解密文本密文。
func (s *Service) decryptTextContent(wsID, resID, cipherB64 string) (string, error) {
	if s.Cipher == nil {
		return "", errors.New("缺少字段解密密钥配置")
	}
	if strings.TrimSpace(cipherB64) == "" {
		return "", errors.New("正文密文已不存在")
	}
	sealed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(cipherB64))
	if err != nil {
		return "", errors.New("密文解码失败")
	}
	aad := []byte("text:" + wsID + ":" + resID)
	plain, err := s.Cipher.Decrypt(sealed, aad)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func (s *Service) serveTextResource(w http.ResponseWriter, r *http.Request, entry RouteEntry, slug string, isBot bool) {
	// 阅后即焚：GET / HEAD / 机器人绝不返回正文，也不消耗内容
	if entry.Burn {
		if entry.Consumed || entry.ConsumedAt != nil || entry.UsedCount >= 1 {
			s.emitStatusEvent(r, entry, http.StatusGone, "exhausted", isBot)
			s.renderStatusPage(w, r, http.StatusGone, "链接已阅后即焚", "此内容已被读取并销毁，无法再次查看。")
			return
		}
		if r.Method == http.MethodHead || isBot {
			s.renderStatusPage(w, r, http.StatusOK, "单次分享待读取", "此内容仅可查看一次，请在浏览器中打开并确认读取。")
			return
		}
		ch, err := s.signChallenge(challengeClaims{
			DomainID:      entry.DomainID,
			ResourceID:    entry.ResourceID,
			Slug:          slug,
			PolicyVersion: entry.PolicyVersion,
			Purpose:       "consume",
		})
		if err != nil {
			s.renderServiceUnavailable(w, r)
			return
		}
		s.emitStatusEvent(r, entry, http.StatusOK, "confirm_required", isBot)
		s.renderBurnConfirmPage(w, r, ch)
		return
	}

	// 普通非阅后即焚文本：若 HEAD 或机器人则仅返安全通用头，不泄露正文
	if r.Method == http.MethodHead || isBot {
		s.renderStatusPage(w, r, http.StatusOK, "分享文本", "请在浏览器中打开查看该文本内容。")
		return
	}

	// 非阅后即焚文本每次实时回源主库解密，确保密文绝不写入 L1/L2 缓存
	resUUID, err := uuid.Parse(entry.ResourceID)
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}
	var wsID uuid.UUID
	var payloadRaw []byte
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT r.workspace_id, r.payload
		FROM resources r
		JOIN workspaces w ON w.id = r.workspace_id
		WHERE r.id = $1 AND w.state = 'active' AND w.region = $2
	`, resUUID, s.Config.Region).Scan(&wsID, &payloadRaw); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}
	tp := parseTextPayload(payloadRaw)
	if tp.Consumed || tp.CipherB64 == "" {
		s.renderStatusPage(w, r, http.StatusGone, "内容已失效", "该文本内容已不可用。")
		return
	}
	plaintext, err := s.decryptTextContent(wsID.String(), resUUID.String(), tp.CipherB64)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusInternalServerError, "暂时无法读取内容", "解密内容失败，请稍后重试。")
		return
	}
	s.emitAnalyticsEvent(r, entry, "view", isBot, 0, "")
	s.renderTextPage(w, r, tp.Format, tp.Language, plaintext, false)
}

// HandleConsume 处理 POST /_lk/consume 阅后即焚原子领取（AT-041）。
// 在主库事务内锁定资源行、复核时间窗/密码授权/未消费、解密明文并立即清空 payload 正文引用 + 设 consumed_at=now(), used_count=1；
// 仅在事务成功提交后才向唯一胜出请求返回 no-store 明文页，其余并发或重放全部 410！
func (s *Service) HandleConsume(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		s.renderStatusPage(w, r, http.StatusMethodNotAllowed, "不支持的请求方式", "请通过确认按钮读取单次分享内容。")
		return
	}
	if !checkSameHostOrigin(r) {
		s.renderStatusPage(w, r, http.StatusForbidden, "请求来源无效", "检测到跨站提交，请刷新页面后重试。")
		return
	}
	if err := s.ensurePolicyFresh(r.Context()); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	var challengeToken string
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var body struct {
			Challenge string `json:"challenge"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4096)).Decode(&body); err != nil {
			s.renderStatusPage(w, r, http.StatusBadRequest, "请求参数无效", "无法解析单次读取请求。")
			return
		}
		challengeToken = strings.TrimSpace(body.Challenge)
	} else {
		if err := r.ParseForm(); err != nil {
			s.renderStatusPage(w, r, http.StatusBadRequest, "请求参数无效", "无法解析单次读取请求。")
			return
		}
		challengeToken = strings.TrimSpace(r.FormValue("challenge"))
	}

	claims, err := s.verifyChallenge(challengeToken, "consume")
	if err != nil {
		s.renderStatusPage(w, r, http.StatusForbidden, "确认页面已过期", "请重新打开原分享链接后再尝试读取。")
		return
	}
	domID, err := uuid.Parse(claims.DomainID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "凭证无效", "请重新打开原分享链接。")
		return
	}
	resID, err := uuid.Parse(claims.ResourceID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "凭证无效", "请重新打开原分享链接。")
		return
	}
	host := s.resolveRequestHost(r.Host)

	var (
		outcomeStatus int
		outcomeTitle  string
		outcomeDetail string
		wonFormat     string
		wonLanguage   string
		wonPlaintext  string
		wonBurn       bool
	)

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 重试前清空上次未提交状态
		wonPlaintext = ""
		wonBurn = false
		outcomeStatus = 0

		// 固定锁序：domain -> resource
		if _, err := pgtx.Exec(r.Context(), `SELECT id FROM domains WHERE id = $1 FOR SHARE`, domID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `SELECT id FROM resources WHERE id = $1 FOR UPDATE`, resID); err != nil {
			return err
		}

		var (
			wsID       uuid.UUID
			domHost    string
			domState   string
			addrStatus string
			kind       string
			resState   string
			resReview  string
			payloadRaw []byte
			activeFrom *time.Time
			expiresAt  *time.Time
			consumedAt *time.Time
			usedCount  int64
			burnFlag   bool
			hasPwd     bool
			policyVer  int64
		)
		err := pgtx.QueryRow(r.Context(), `
			SELECT r.workspace_id, d.hostname, d.state, a.status, r.kind, r.state, r.review, r.payload,
			       r.active_from, r.expires_at, r.consumed_at, r.used_count, r.burn,
			       (r.access_hash IS NOT NULL AND r.access_hash <> ''), r.policy_version
			FROM addresses a
			JOIN domains d ON d.id = a.domain_id
			JOIN resources r ON r.id = a.resource_id
			JOIN workspaces w ON w.id = r.workspace_id
			WHERE d.id = $1 AND r.id = $2 AND a.slug = $3 AND d.region = $4 AND w.state = 'active'
		`, domID, resID, claims.Slug, s.Config.Region).Scan(
			&wsID, &domHost, &domState, &addrStatus, &kind, &resState, &resReview, &payloadRaw,
			&activeFrom, &expiresAt, &consumedAt, &usedCount, &burnFlag, &hasPwd, &policyVer,
		)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusNotFound, "链接不存在", "未找到对应的单次分享。"
				return nil
			}
			return err
		}
		if !strings.EqualFold(domHost, host) || domState != "active" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusMisdirectedRequest, "域名不可用", "该域名当前未启用或与请求不匹配。"
			return nil
		}
		if addrStatus == "tombstone" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已失效", "该地址已被停用或更换。"
			return nil
		}
		if kind != "text" || !burnFlag {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusBadRequest, "不支持单次读取", "该链接不是阅后即焚文本分享。"
			return nil
		}
		if resReview == "blocked" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusUnavailableForLegalReasons, "链接已被限制访问", "该内容已被平台停用。"
			return nil
		}
		if resState == "deleted" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已失效", "该内容已删除。"
			return nil
		}
		if resReview == "pending" || resReview == "error" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusLocked, "链接正在安全审核中", "该内容尚未通过安全检查。"
			return nil
		}
		if resState == "paused" || resState == "draft" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已暂停", "该内容已暂停访问。"
			return nil
		}
		now := time.Now().UTC()
		if activeFrom != nil && now.Before(*activeFrom) {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusNotFound, "链接尚未生效", "该链接尚未到可访问时间。"
			return nil
		}
		if expiresAt != nil && !now.Before(*expiresAt) {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已过期", "该链接已超过有效访问时间。"
			return nil
		}
		if hasPwd {
			ok, gErr := s.hasValidGrantTx(r.Context(), pgtx, r, resID, policyVer)
			if gErr != nil {
				return gErr
			}
			if !ok {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusForbidden, "需要访问密码", "访问授权已失效或过期，请重新输入访问密码。"
				return nil
			}
		}

		tp := parseTextPayload(payloadRaw)
		if consumedAt != nil || usedCount >= 1 || tp.Consumed || strings.TrimSpace(tp.CipherB64) == "" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已阅后即焚", "此内容已被读取并销毁，无法再次查看。"
			return nil
		}

		// 先解密验证成功，再原子抹除密文并置 consumed_at（避免解密故障误烧正文）
		plaintext, decErr := s.decryptTextContent(wsID.String(), resID.String(), tp.CipherB64)
		if decErr != nil {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusInternalServerError, "暂时无法读取内容", "读取内容失败，请稍后再试。"
			return nil
		}

		newPolicyVer := policyVer + 1
		tag, err := pgtx.Exec(r.Context(), `
			UPDATE resources
			SET consumed_at = now(),
			    used_count = used_count + 1,
			    payload = jsonb_build_object(
			        'format', COALESCE(NULLIF(payload->>'format', ''), 'plain'),
			        'language', COALESCE(payload->>'language', ''),
			        'editable', false,
			        'burn', true,
			        'consumed', true
			    ),
			    policy_version = $2,
			    updated_at = now()
			WHERE id = $1 AND consumed_at IS NULL AND used_count < 1
		`, resID, newPolicyVer)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已阅后即焚", "此内容已被读取并销毁，无法再次查看。"
			return nil
		}

		_, _ = pgtx.Exec(r.Context(), `
			UPDATE access_grants SET revoked_at = now()
			WHERE resource_id = $1 AND revoked_at IS NULL
		`, resID)
		_, _ = pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer)

		wonFormat = tp.Format
		wonLanguage = tp.Language
		wonPlaintext = plaintext
		wonBurn = true
		return nil
	})
	if txErr != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	if wonBurn {
		// 事务已提交，清理边缘缓存并唤醒其余节点后才发送明文
		s.invalidateResource(r.Context(), resID.String())
		if s.Redis != nil {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, resID.String()).Err()
		}
		// 仅采集无正文的元数据 view 事件（绝不记录明文/slug/标题）
		var wsIDStr string
		var limitsRaw []byte
		if qErr := s.Pool.QueryRow(r.Context(), `
			SELECT r.workspace_id, pv.limits
			FROM resources r JOIN workspaces w ON w.id = r.workspace_id JOIN plan_versions pv ON pv.id = w.plan_id
			WHERE r.id = $1
		`, resID).Scan(&wsIDStr, &limitsRaw); qErr == nil {
			s.emitAnalyticsEvent(r, RouteEntry{
				ResourceID:    resID.String(),
				WorkspaceID:   wsIDStr,
				DomainID:      domID.String(),
				Kind:          "text",
				RetentionDays: parseRetentionDays(limitsRaw),
			}, "view", isPreviewBotUA(r.UserAgent()), 0, "")
		}
		s.renderTextPage(w, r, wonFormat, wonLanguage, wonPlaintext, true)
		return
	}

	if outcomeStatus == 0 {
		outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已阅后即焚", "该单次分享内容已不可用。"
	}
	s.renderStatusPage(w, r, outcomeStatus, outcomeTitle, outcomeDetail)
}

func (s *Service) renderBurnConfirmPage(w http.ResponseWriter, r *http.Request, challenge string) {
	setSafeVisitorFormHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	flameHead := `<div class="head-row"><div class="icon-mark tone-err" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5c.8 3.2 4.5 5 5.6 8.8A6 6 0 1 1 6.2 13c0-2.6 1.5-4.8 3.1-6.5-.1 1.6.7 2.8 1.6 3.3-.2-2.6.5-5.3 1.1-7.3Z"/></svg></div><span class="status-pill"><span class="dot dot-err" aria-hidden="true"></span>仅限一次</span></div>`
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
%s<title>单次分享确认 · %s</title>
<style>%s</style>
</head>
<body>
<main>
%s
<h1>阅后即焚内容</h1>
<p>此内容仅可查看一次，打开后将立即销毁，刷新或再次打开均无法恢复。</p>
<form method="post" action="/_lk/consume">
<input type="hidden" name="challenge" value="%s">
<button type="submit" class="btn-burn">读取一次，打开后即失效</button>
</form>
<p class="hint">请确认当前浏览环境安全后再打开。</p>
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`, s.faviconLinkHTML(r), htmltpl.EscapeString(s.brandName(r)), commonPageCSS, flameHead, htmltpl.EscapeString(challenge), s.footerBrandHTML(r))
	_, _ = w.Write([]byte(page))
}

const textReaderCSS = `
:root{
  color-scheme:light dark;
  --bg:#f4f5f7;
  --card:#ffffff;
  --code-bg:#f6f7f9;
  --ink:#111827;
  --muted:#6b7280;
  --line:#e5e7eb;
  --link:#2563eb;
  --focus:#2563eb;
  --ok:#15803d;
  --warn:#b45309;
  --warn-bg:#fffbeb;
  --warn-line:#fde68a;
  --shadow:0 1px 3px rgba(17,24,39,0.06),0 1px 2px rgba(17,24,39,0.04);
  --scroll-thumb:rgba(107,114,128,0.28);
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
    --code-bg:#161922;
    --ink:#f3f4f6;
    --muted:#9ca3af;
    --line:rgba(255,255,255,0.08);
    --link:#93c5fd;
    --focus:#60a5fa;
    --ok:#4ade80;
    --warn:#fbbf24;
    --warn-bg:rgba(251,191,36,0.08);
    --warn-line:rgba(251,191,36,0.22);
    --shadow:inset 0 1px 0 rgba(255,255,255,0.06),0 18px 40px rgba(0,0,0,0.45);
    --scroll-thumb:rgba(156,163,175,0.32);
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
  padding:32px 16px 48px;
}
main{
  max-width:820px;
  margin:0 auto;
  background:var(--card);
  border:1px solid var(--line);
  border-radius:10px;
  padding:24px 28px 20px;
  box-shadow:var(--shadow);
  animation:lk-rise 180ms var(--ease-out) both;
}
.head{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  margin-bottom:20px;
  padding-bottom:16px;
  border-bottom:1px solid var(--line);
}
.head-title{display:flex;align-items:center;gap:10px;min-width:0}
.doc-ico{
  width:32px;
  height:32px;
  border-radius:8px;
  display:flex;
  align-items:center;
  justify-content:center;
  background:var(--code-bg);
  border:1px solid var(--line);
  color:var(--ink);
  flex-shrink:0;
}
h1{font-size:18px;font-weight:600;margin:0;letter-spacing:-0.015em;line-height:1.32;color:var(--ink)}
.head-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.meta-pill{
  display:inline-flex;
  align-items:center;
  gap:6px;
  font-size:12px;
  font-weight:500;
  line-height:1;
  padding:5px 10px;
  border-radius:999px;
  background:var(--code-bg);
  border:1px solid var(--line);
  color:var(--muted);
  white-space:nowrap;
}
.dot{width:6px;height:6px;border-radius:50%;background:var(--muted);flex-shrink:0}
.dot-ok{background:var(--ok)}
.dot-warn{background:var(--warn)}
.burn-warn{
  display:flex;
  align-items:flex-start;
  gap:10px;
  background:var(--warn-bg);
  border:1px solid var(--warn-line);
  color:var(--ink);
  border-radius:8px;
  padding:11px 13px;
  margin-bottom:18px;
  font-size:13px;
  line-height:1.55;
}
.burn-warn svg{flex-shrink:0;margin-top:2px;color:var(--warn)}
pre{
  margin:0;
  background:var(--code-bg);
  border:1px solid var(--line);
  border-radius:8px;
  padding:16px 18px;
  overflow-x:auto;
  font:13.5px/1.72 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;
  font-variant-numeric:tabular-nums;
  color:var(--ink);
  white-space:pre-wrap;
  word-break:break-word;
  scrollbar-width:thin;
  scrollbar-color:var(--scroll-thumb) transparent;
}
.md{max-width:72ch;color:var(--ink);font-size:15px;line-height:1.72}
.md h1,.md h2,.md h3,.md h4{margin:22px 0 10px;line-height:1.35;text-wrap:balance;letter-spacing:-0.01em}
.md h1:first-child,.md h2:first-child,.md h3:first-child{margin-top:0}
.md p{margin:10px 0}
.md blockquote{
  margin:12px 0;
  padding:10px 14px;
  border:1px solid var(--line);
  border-radius:8px;
  background:var(--code-bg);
  color:var(--muted);
}
.md code{
  background:var(--code-bg);
  padding:2px 6px;
  border-radius:5px;
  font:0.9em/1.4 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
}
.md pre{margin:12px 0}
.md pre code{background:transparent;padding:0;font-size:13.5px}
.md ul{padding-left:22px;margin:10px 0}
.md li{margin:4px 0}
.img-blocked{
  display:inline-flex;
  align-items:center;
  font-size:13px;
  line-height:1.4;
  color:var(--muted);
  background:var(--code-bg);
  border:1px solid var(--line);
  padding:2px 8px;
  border-radius:6px;
}
a{
  color:var(--link);
  text-decoration:underline;
  text-underline-offset:3px;
  transition:color 150ms var(--ease-out);
}
@media(hover:hover) and (pointer:fine){a:hover{color:var(--ink)}}
a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
footer{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:13px;
  line-height:1.55;
  color:var(--muted);
  border-top:1px solid var(--line);
  padding-top:14px;
  margin-top:22px;
}
@keyframes lk-rise{
  from{opacity:0.92;transform:translateY(6px)}
  to{opacity:1;transform:translateY(0)}
}
@media(max-width:520px){
  body{padding:18px 12px 32px}
  main{padding:18px 16px 16px}
  pre{padding:14px}
}
@media(prefers-reduced-motion:reduce){
  main{animation:none}
  a{transition-duration:100ms;transition-property:opacity,color}
}
`

func (s *Service) renderTextPage(w http.ResponseWriter, r *http.Request, format, language, content string, burned bool) {
	setSafeVisitorHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)

	badge := "纯文本"
	var bodyHTML string
	switch format {
	case "markdown":
		badge = "Markdown"
		bodyHTML = fmt.Sprintf(`<article class="md">%s</article>`, renderSafeMarkdown(content))
	case "code":
		langLabel := sanitizeLangIdent(language)
		if langLabel != "" {
			badge = "代码 · " + langLabel
		} else {
			badge = "代码"
		}
		bodyHTML = fmt.Sprintf(`<pre><code class="language-%s">%s</code></pre>`, htmltpl.EscapeString(langLabel), htmltpl.EscapeString(content))
	case "json":
		badge = "JSON"
		pretty := content
		var buf bytes.Buffer
		if err := json.Indent(&buf, []byte(content), "", "  "); err == nil {
			pretty = buf.String()
		}
		bodyHTML = fmt.Sprintf(`<pre><code class="language-json">%s</code></pre>`, htmltpl.EscapeString(pretty))
	default:
		bodyHTML = fmt.Sprintf(`<pre>%s</pre>`, htmltpl.EscapeString(content))
	}

	statusPill := `<span class="meta-pill"><span class="dot dot-ok" aria-hidden="true"></span>只读展示</span>`
	burnBanner := ""
	if burned {
		statusPill = `<span class="meta-pill"><span class="dot dot-warn" aria-hidden="true"></span>已销毁 · 仅本次可见</span>`
		burnBanner = `<div class="burn-warn" role="alert"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 9.5v4.5"/><path d="M12 17h.01"/></svg><span>此内容已从服务器销毁，关闭或刷新页面后将无法再次查看，请及时保存所需信息。</span></div>`
	}

	docIcon := `<div class="doc-ico" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg></div>`

	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
%s<title>分享文本 · %s</title>
<style>%s</style>
</head>
<body>
<main>
<header class="head">
<div class="head-title">%s<h1>分享文本</h1></div>
<div class="head-meta"><span class="meta-pill">%s</span>%s</div>
</header>
%s
%s
<footer>%s<a href="/_lk/report">举报此链接</a></footer>
</main>
</body>
</html>`, s.faviconLinkHTML(r), htmltpl.EscapeString(s.brandName(r)), textReaderCSS, docIcon, htmltpl.EscapeString(badge), statusPill, burnBanner, bodyHTML, s.footerBrandHTML(r))
	_, _ = w.Write([]byte(page))
}

var (
	langIdentPattern = regexp.MustCompile(`^[a-zA-Z0-9_+-]{1,32}$`)
	mdImagePattern   = regexp.MustCompile(`!\[([^\]]*)\]\([^)]+\)`)
	mdLinkPattern    = regexp.MustCompile(`\[([^\]]+)\]\((https?://[^)\s]+)\)`)
	mdInlineCodePat  = regexp.MustCompile("`([^`]+)`")
	mdBoldPat        = regexp.MustCompile(`\*\*([^*]+)\*\*`)
	mdItalicPat      = regexp.MustCompile(`\*([^*]+)\*`)
)

func sanitizeLangIdent(raw string) string {
	s := strings.TrimSpace(raw)
	if langIdentPattern.MatchString(s) {
		return strings.ToLower(s)
	}
	return ""
}

// renderSafeMarkdown 为纯 Go 零依赖安全 Markdown 渲染器：
// 1. 先对全部输入执行 HTML 转义，绝对禁止任何原生 HTML / script / 事件属性执行；
// 2. 屏蔽所有远程图片加载（仅显示文字占位）；
// 3. 链接仅允许 http:// / https:// 并强加 rel="noopener noreferrer nofollow" target="_blank"。
func renderSafeMarkdown(src string) string {
	lines := strings.Split(strings.ReplaceAll(src, "\r\n", "\n"), "\n")
	var out strings.Builder
	inCode := false
	inList := false

	closeList := func() {
		if inList {
			out.WriteString("</ul>\n")
			inList = false
		}
	}

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") {
			closeList()
			if !inCode {
				lang := sanitizeLangIdent(strings.TrimPrefix(trimmed, "```"))
				out.WriteString(fmt.Sprintf(`<pre><code class="language-%s">`, htmltpl.EscapeString(lang)))
				inCode = true
			} else {
				out.WriteString("</code></pre>\n")
				inCode = false
			}
			continue
		}
		if inCode {
			out.WriteString(htmltpl.EscapeString(line))
			out.WriteByte('\n')
			continue
		}
		if trimmed == "" {
			closeList()
			continue
		}
		if strings.HasPrefix(trimmed, "- ") || strings.HasPrefix(trimmed, "* ") {
			if !inList {
				out.WriteString("<ul>\n")
				inList = true
			}
			out.WriteString("<li>" + formatSafeInlineMD(strings.TrimSpace(trimmed[2:])) + "</li>\n")
			continue
		}
		closeList()
		if strings.HasPrefix(trimmed, "> ") {
			out.WriteString("<blockquote>" + formatSafeInlineMD(strings.TrimSpace(trimmed[2:])) + "</blockquote>\n")
			continue
		}
		if level := countHeadingLevel(trimmed); level > 0 {
			text := strings.TrimSpace(trimmed[level:])
			out.WriteString(fmt.Sprintf("<h%d>%s</h%d>\n", level, formatSafeInlineMD(text), level))
			continue
		}
		out.WriteString("<p>" + formatSafeInlineMD(trimmed) + "</p>\n")
	}
	closeList()
	if inCode {
		out.WriteString("</code></pre>\n")
	}
	return out.String()
}

func countHeadingLevel(s string) int {
	n := 0
	for n < len(s) && n < 6 && s[n] == '#' {
		n++
	}
	if n > 0 && n < len(s) && s[n] == ' ' {
		return n
	}
	return 0
}

func formatSafeInlineMD(raw string) string {
	// 第一步：彻底 HTML 转义，阻断一切原生 HTML / XSS
	escaped := htmltpl.EscapeString(raw)

	// 第二步：用占位符隔离行内代码、远程图片与外链，防止后续粗/斜体正则破坏 URL 中的 * / ` / '
	var tokens []string
	stash := func(htmlFragment string) string {
		tok := fmt.Sprintf("\x00LKM%d\x00", len(tokens))
		tokens = append(tokens, htmlFragment)
		return tok
	}

	escaped = mdInlineCodePat.ReplaceAllStringFunc(escaped, func(m string) string {
		sub := mdInlineCodePat.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		return stash("<code>" + sub[1] + "</code>")
	})

	// 屏蔽远程图片（docs/11-text.md：默认禁止远程图片加载）
	escaped = mdImagePattern.ReplaceAllStringFunc(escaped, func(m string) string {
		sub := mdImagePattern.FindStringSubmatch(m)
		alt := "图片"
		if len(sub) > 1 && strings.TrimSpace(sub[1]) != "" {
			alt = sub[1]
		}
		return stash(`<span class="img-blocked">[已屏蔽远程图片：` + alt + `]</span>`)
	})

	// 仅允许 http/https 安全外链
	escaped = mdLinkPattern.ReplaceAllStringFunc(escaped, func(m string) string {
		sub := mdLinkPattern.FindStringSubmatch(m)
		if len(sub) != 3 {
			return m
		}
		href := strings.TrimSpace(htmltpl.UnescapeString(sub[2]))
		if strings.ContainsAny(href, " \t\r\n") || (!strings.HasPrefix(strings.ToLower(href), "http://") && !strings.HasPrefix(strings.ToLower(href), "https://")) {
			return sub[1]
		}
		label := mdBoldPat.ReplaceAllString(sub[1], "<strong>$1</strong>")
		label = mdItalicPat.ReplaceAllString(label, "<em>$1</em>")
		return stash(`<a href="` + htmltpl.EscapeString(href) + `" target="_blank" rel="noopener noreferrer nofollow">` + label + `</a>`)
	})

	// 第三步：安全处理正文中的基础行内样式
	escaped = mdBoldPat.ReplaceAllString(escaped, "<strong>$1</strong>")
	escaped = mdItalicPat.ReplaceAllString(escaped, "<em>$1</em>")

	// 第四步：按逆序还原占位符（避免嵌套引用失效）
	for i := len(tokens) - 1; i >= 0; i-- {
		tok := fmt.Sprintf("\x00LKM%d\x00", i)
		escaped = strings.ReplaceAll(escaped, tok, tokens[i])
	}
	return escaped
}
