package billing

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const defaultAlipayGatewayURL = "https://openapi.alipay.com/gateway.do"

var alipayCSTZone = time.FixedZone("CST", 8*3600)

// AlipayClient 是纯标准库实现的支付宝电脑网站支付（alipay.trade.page.pay）与 RSA2 验签客户端。
type AlipayClient struct {
	AppID      string
	PrivateKey *rsa.PrivateKey
	PublicKey  *rsa.PublicKey
	GatewayURL string
	Now        func() time.Time
}

// AlipayPagePayParams 描述发起支付宝电脑网站支付所需的业务参数。
type AlipayPagePayParams struct {
	OutTradeNo  string
	AmountMinor int64 // 单位：分（CNY）
	Subject     string
	NotifyURL   string
	ReturnURL   string
}

// NewAlipayClient 根据 AppID、应用私钥、支付宝公钥及可选网关地址构建客户端。
// 私钥/公钥兼容 PKCS#1、PKCS#8、X.509 证书公钥以及无 PEM 头尾的裸 Base64。
func NewAlipayClient(appID, privateKeyRaw, publicKeyRaw, gatewayURL string) (*AlipayClient, error) {
	id := strings.TrimSpace(appID)
	if id == "" {
		return nil, errors.New("缺少支付宝 AppID")
	}
	priv, err := parseRSAPrivateKey(privateKeyRaw)
	if err != nil {
		return nil, fmt.Errorf("解析支付宝应用私钥失败: %w", err)
	}
	pub, err := parseRSAPublicKey(publicKeyRaw)
	if err != nil {
		return nil, fmt.Errorf("解析支付宝公钥失败: %w", err)
	}
	gw := strings.TrimSpace(gatewayURL)
	if gw == "" {
		gw = defaultAlipayGatewayURL
	}
	return &AlipayClient{
		AppID:      id,
		PrivateKey: priv,
		PublicKey:  pub,
		GatewayURL: gw,
	}, nil
}

// NewAlipayVerifierClient 仅加载支付宝公钥用于回调验签（不强制要求私钥）。
func NewAlipayVerifierClient(appID, publicKeyRaw string) (*AlipayClient, error) {
	id := strings.TrimSpace(appID)
	if id == "" {
		return nil, errors.New("缺少支付宝 AppID")
	}
	pub, err := parseRSAPublicKey(publicKeyRaw)
	if err != nil {
		return nil, fmt.Errorf("解析支付宝公钥失败: %w", err)
	}
	return &AlipayClient{
		AppID:     id,
		PublicKey: pub,
	}, nil
}

// CreatePagePayURL 构造带 RSA2 签名的 alipay.trade.page.pay 跳转 URL。
func (c *AlipayClient) CreatePagePayURL(p AlipayPagePayParams) (string, error) {
	if c == nil || c.PrivateKey == nil {
		return "", errors.New("支付宝客户端私钥未初始化")
	}
	if strings.TrimSpace(p.OutTradeNo) == "" {
		return "", errors.New("缺少商户订单号 out_trade_no")
	}
	if p.AmountMinor <= 0 {
		return "", errors.New("支付金额必须大于 0")
	}
	subject := strings.TrimSpace(p.Subject)
	if subject == "" {
		subject = "Linketic 套餐订阅"
	}
	now := time.Now().In(alipayCSTZone)
	if c.Now != nil {
		now = c.Now().In(alipayCSTZone)
	}
	bizBytes, err := json.Marshal(map[string]string{
		"out_trade_no": strings.TrimSpace(p.OutTradeNo),
		"product_code": "FAST_INSTANT_TRADE_PAY",
		"total_amount": formatMinorCNY(p.AmountMinor),
		"subject":      subject,
	})
	if err != nil {
		return "", err
	}
	params := map[string]string{
		"app_id":      c.AppID,
		"method":      "alipay.trade.page.pay",
		"format":      "JSON",
		"charset":     "utf-8",
		"sign_type":   "RSA2",
		"timestamp":   now.Format("2006-01-02 15:04:05"),
		"version":     "1.0",
		"biz_content": string(bizBytes),
	}
	if strings.TrimSpace(p.NotifyURL) != "" {
		params["notify_url"] = strings.TrimSpace(p.NotifyURL)
	}
	if strings.TrimSpace(p.ReturnURL) != "" {
		params["return_url"] = strings.TrimSpace(p.ReturnURL)
	}
	signContent := buildAlipaySignContent(params, false)
	sig, err := signRSA2SHA256(c.PrivateKey, []byte(signContent))
	if err != nil {
		return "", err
	}
	q := url.Values{}
	for k, v := range params {
		q.Set(k, v)
	}
	q.Set("sign", sig)

	gw := strings.TrimSpace(c.GatewayURL)
	if gw == "" {
		gw = defaultAlipayGatewayURL
	}
	sep := "?"
	if strings.Contains(gw, "?") {
		sep = "&"
	}
	return gw + sep + q.Encode(), nil
}

// VerifyCallback 对支付宝异步通知表单执行 RSA2 公钥验签（排除 sign、sign_type 及空值参数）。
func (c *AlipayClient) VerifyCallback(values url.Values) error {
	if c == nil || c.PublicKey == nil {
		return errors.New("支付宝验签公钥未初始化")
	}
	sign := strings.TrimSpace(values.Get("sign"))
	if sign == "" {
		return errors.New("缺少签名字段 sign")
	}
	if st := strings.TrimSpace(values.Get("sign_type")); st != "" && !strings.EqualFold(st, "RSA2") {
		return fmt.Errorf("不支持的签名类型 %q（仅支持 RSA2）", st)
	}
	filtered := make(map[string]string, len(values))
	for k, vals := range values {
		if k == "sign" || k == "sign_type" || len(vals) == 0 {
			continue
		}
		if vals[0] == "" {
			continue
		}
		filtered[k] = vals[0]
	}
	signContent := buildAlipaySignContent(filtered, true)
	return verifyRSA2SHA256(c.PublicKey, []byte(signContent), sign)
}

// buildAlipaySignContent 构造支付宝 RSA2 待签名串。
// 官方规范：发起支付请求时必须保留 sign_type（excludeSignType=false）；异步回调验签时必须排除 sign_type（excludeSignType=true）。
func buildAlipaySignContent(params map[string]string, excludeSignType bool) string {
	keys := make([]string, 0, len(params))
	for k, v := range params {
		if k == "sign" || v == "" {
			continue
		}
		if excludeSignType && k == "sign_type" {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for i, k := range keys {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(params[k])
	}
	return b.String()
}

func signRSA2SHA256(priv *rsa.PrivateKey, data []byte) (string, error) {
	sum := sha256.Sum256(data)
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sig), nil
}

func verifyRSA2SHA256(pub *rsa.PublicKey, data []byte, sigB64 string) error {
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigB64))
	if err != nil {
		return errors.New("签名 Base64 格式无效")
	}
	sum := sha256.Sum256(data)
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig); err != nil {
		return errors.New("RSA2 签名验证失败")
	}
	return nil
}

// formatMinorCNY 将整数分精确格式化为两位小数元字符串（如 12900 -> "129.00"）。
func formatMinorCNY(amountMinor int64) string {
	neg := amountMinor < 0
	if neg {
		amountMinor = -amountMinor
	}
	s := fmt.Sprintf("%d.%02d", amountMinor/100, amountMinor%100)
	if neg {
		return "-" + s
	}
	return s
}

// parseCNYToMinor 将元字符串（如 "129.00"、"129.5"、"129"）严格解析为整数分，拒绝非法格式/负数/超 2 位小数。
func parseCNYToMinor(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, errors.New("金额为空")
	}
	if strings.HasPrefix(s, "-") || strings.HasPrefix(s, "+") {
		return 0, errors.New("金额不允许带符号")
	}
	parts := strings.Split(s, ".")
	if len(parts) > 2 {
		return 0, errors.New("金额格式无效")
	}
	intPart := parts[0]
	if intPart == "" {
		return 0, errors.New("金额整数部分为空")
	}
	yuan, err := strconv.ParseInt(intPart, 10, 64)
	if err != nil || yuan < 0 {
		return 0, errors.New("金额整数部分无效")
	}
	var fen int64
	if len(parts) == 2 {
		frac := parts[1]
		if len(frac) == 0 || len(frac) > 2 {
			return 0, errors.New("金额小数位数仅支持 1–2 位")
		}
		if len(frac) == 1 {
			frac += "0"
		}
		f, err := strconv.ParseInt(frac, 10, 64)
		if err != nil || f < 0 || f > 99 {
			return 0, errors.New("金额小数部分无效")
		}
		fen = f
	}
	return yuan*100 + fen, nil
}

// decodeKeyDER 兼容 PEM 格式与无头尾裸 Base64 密钥文本。
func decodeKeyDER(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("密钥内容为空")
	}
	if strings.Contains(trimmed, "-----BEGIN ") {
		block, _ := pem.Decode([]byte(trimmed))
		if block == nil {
			return nil, errors.New("PEM 块解码失败")
		}
		return block.Bytes, nil
	}
	clean := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\n' || r == '\r' || r == '\t' {
			return -1
		}
		return r
	}, trimmed)
	der, err := base64.StdEncoding.DecodeString(clean)
	if err != nil {
		return nil, errors.New("Base64 解码失败")
	}
	return der, nil
}

// parseRSAPrivateKey 兼容 PKCS#8 与 PKCS#1 RSA 私钥（PEM 或裸 Base64）。
func parseRSAPrivateKey(raw string) (*rsa.PrivateKey, error) {
	der, err := decodeKeyDER(raw)
	if err != nil {
		return nil, err
	}
	if key, err := x509.ParsePKCS8PrivateKey(der); err == nil {
		if rsaKey, ok := key.(*rsa.PrivateKey); ok {
			return rsaKey, nil
		}
		return nil, errors.New("PKCS#8 私钥不是 RSA 类型")
	}
	if rsaKey, err := x509.ParsePKCS1PrivateKey(der); err == nil {
		return rsaKey, nil
	}
	return nil, errors.New("无法识别 RSA 私钥格式（支持 PKCS#1 与 PKCS#8）")
}

// parseRSAPublicKey 兼容 PKIX 公钥、PKCS#1 公钥与 X.509 证书公钥（PEM 或裸 Base64）。
func parseRSAPublicKey(raw string) (*rsa.PublicKey, error) {
	der, err := decodeKeyDER(raw)
	if err != nil {
		return nil, err
	}
	if pub, err := x509.ParsePKIXPublicKey(der); err == nil {
		if rsaPub, ok := pub.(*rsa.PublicKey); ok {
			return rsaPub, nil
		}
		return nil, errors.New("PKIX 公钥不是 RSA 类型")
	}
	if rsaPub, err := x509.ParsePKCS1PublicKey(der); err == nil {
		return rsaPub, nil
	}
	if cert, err := x509.ParseCertificate(der); err == nil {
		if rsaPub, ok := cert.PublicKey.(*rsa.PublicKey); ok {
			return rsaPub, nil
		}
		return nil, errors.New("证书公钥不是 RSA 类型")
	}
	return nil, errors.New("无法识别 RSA 公钥格式（支持 PKIX、PKCS#1 与 X.509 证书）")
}
