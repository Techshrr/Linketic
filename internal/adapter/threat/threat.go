package threat

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"time"
)

// Verdict 表示安全扫描结果。
type Verdict string

const (
	VerdictApproved Verdict = "approved"
	VerdictBlocked  Verdict = "blocked"
	VerdictError    Verdict = "error"
)

// Result 表示单次扫描返回值。
type Result struct {
	Verdict  Verdict
	Provider string
	Reason   string
}

// Scanner 抽象 URL 安全扫描适配器。
type Scanner interface {
	ScanURL(ctx context.Context, targetURL string) (Result, error)
	Mode() string
}

// FixtureScanner 为仅限 development/test 使用的确定性本地安全审核模拟器。
// 规则：
// - 主机含 blocked.test 或 malware.test -> blocked（模拟拦截）
// - 主机含 timeout.test -> 返回 error（模拟扫描器超时/故障，资源保持未发布）
// - 主机含 delay.test -> 延迟 DelayDuration 后返回 approved（模拟乱序/版本覆盖测试 AT-011）
// - 其他合法 HTTP/HTTPS 目标 -> approved
type FixtureScanner struct {
	DelayDuration time.Duration
	ForceVerdict  Verdict
}

// NewFixtureScanner 创建本地模拟安全审核器；生产环境拒绝启用。
func NewFixtureScanner(appEnv string) (*FixtureScanner, error) {
	if appEnv == "production" {
		return nil, errors.New("生产环境禁止启用 fixture 安全扫描适配器")
	}
	return &FixtureScanner{
		DelayDuration: 1500 * time.Millisecond,
	}, nil
}

func (f *FixtureScanner) Mode() string { return "fixture" }

// ScanURL 按确定性规则返回审核判定。
func (f *FixtureScanner) ScanURL(ctx context.Context, targetURL string) (Result, error) {
	if f.ForceVerdict != "" {
		if f.ForceVerdict == VerdictError {
			return Result{Verdict: VerdictError, Provider: "fixture", Reason: "模拟扫描服务不可用"}, errors.New("fixture scanner error")
		}
		return Result{Verdict: f.ForceVerdict, Provider: "fixture", Reason: "模拟固定结果"}, nil
	}

	u, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil {
		return Result{Verdict: VerdictBlocked, Provider: "fixture", Reason: "目标地址格式无效"}, nil
	}
	host := strings.ToLower(u.Hostname())

	if host == "blocked.test" || strings.HasSuffix(host, ".blocked.test") ||
		host == "malware.test" || strings.HasSuffix(host, ".malware.test") {
		return Result{Verdict: VerdictBlocked, Provider: "fixture", Reason: "目标地址命中本地模拟风险规则"}, nil
	}
	if host == "timeout.test" || strings.HasSuffix(host, ".timeout.test") {
		return Result{Verdict: VerdictError, Provider: "fixture", Reason: "模拟安全扫描超时"}, errors.New("fixture scanner timeout")
	}
	if host == "delay.test" || strings.HasSuffix(host, ".delay.test") {
		delay := f.DelayDuration
		if delay <= 0 {
			delay = 1500 * time.Millisecond
		}
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return Result{Verdict: VerdictError, Provider: "fixture", Reason: "扫描上下文已取消"}, ctx.Err()
		case <-timer.C:
		}
	}
	return Result{Verdict: VerdictApproved, Provider: "fixture", Reason: "通过本地模拟安全检查"}, nil
}
