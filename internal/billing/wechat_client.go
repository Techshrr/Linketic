package billing

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/version"
)

const (
	defaultWechatAPIBaseURL = "https://api.mch.weixin.qq.com"
	wechatTimestampMaxSkew  = 5 * time.Minute
)

// WechatPayClient 是纯标准库实现的微信支付 v3 Native 下单、验签与 AES-256-GCM 解密客户端。
type WechatPayClient struct {
	MchID       string
	AppID       string
	MchSerialNo string
	PrivateKey  *rsa.PrivateKey
	APIV3Key    []byte
	PublicKeyID string
	PublicKey   *rsa.PublicKey
	BaseURL     string
	HTTPClient  *http.Client
	Now         func() time.Time
}

// WechatNativeOrderParams 描述调用 /v3/pay/transactions/native 的下单参数。
type WechatNativeOrderParams struct {
	OutTradeNo  string
	Description string
	AmountMinor int64 // 单位：分（CNY）
	NotifyURL   string
}

// WechatCallbackNotification 映射微信支付 v3 异步通知外层信封。
type WechatCallbackNotification struct {
	ID           string `json:"id"`
	CreateTime   string `json:"create_time"`
	EventType    string `json:"event_type"`
	ResourceType string `json:"resource_type"`
	Resource     struct {
		Algorithm      string `json:"algorithm"`
		Ciphertext     string `json:"ciphertext"`
		AssociatedData string `json:"associated_data"`
		Nonce          string `json:"nonce"`
	} `json:"resource"`
}

// WechatTransactionPayload 映射解密后的微信支付 v3 交易结果对象。
type WechatTransactionPayload struct {
	AppID         string `json:"appid"`
	MchID         string `json:"mchid"`
	OutTradeNo    string `json:"out_trade_no"`
	TransactionID string `json:"transaction_id"`
	TradeType     string `json:"trade_type"`
	TradeState    string `json:"trade_state"`
	SuccessTime   string `json:"success_time"`
	Amount        struct {
		Total         int64  `json:"total"`
		PayerTotal    int64  `json:"payer_total"`
		Currency      string `json:"currency"`
		PayerCurrency string `json:"payer_currency"`
	} `json:"amount"`
}

// WechatPayConfig 汇总构造微信支付 v3 客户端所需参数。
type WechatPayConfig struct {
	MchID       string
	AppID       string
	MchSerialNo string
	PrivateKey  string
	APIV3Key    string
	PublicKeyID string
	PublicKey   string
	BaseURL     string
}

// NewWechatPayClient 初始化完整微信支付 v3 客户端（下单 + 回调验签与解密）。
func NewWechatPayClient(cfg WechatPayConfig) (*WechatPayClient, error) {
	mchID := strings.TrimSpace(cfg.MchID)
	appID := strings.TrimSpace(cfg.AppID)
	serial := strings.TrimSpace(cfg.MchSerialNo)
	v3Key := strings.TrimSpace(cfg.APIV3Key)
	if mchID == "" || appID == "" || serial == "" {
		return nil, errors.New("缺少微信支付商户号、AppID 或商户证书序列号")
	}
	if len(v3Key) != 32 {
		return nil, errors.New("微信支付 APIv3 密钥长度必须为 32 字节")
	}
	priv, err := parseRSAPrivateKey(cfg.PrivateKey)
	if err != nil {
		return nil, fmt.Errorf("解析微信支付商户私钥失败: %w", err)
	}
	pub, err := parseRSAPublicKey(cfg.PublicKey)
	if err != nil {
		return nil, fmt.Errorf("解析微信支付公钥/平台证书失败: %w", err)
	}
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if base == "" {
		base = defaultWechatAPIBaseURL
	}
	return &WechatPayClient{
		MchID:       mchID,
		AppID:       appID,
		MchSerialNo: serial,
		PrivateKey:  priv,
		APIV3Key:    []byte(v3Key),
		PublicKeyID: strings.TrimSpace(cfg.PublicKeyID),
		PublicKey:   pub,
		BaseURL:     base,
		HTTPClient:  domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, nil),
	}, nil
}

// BuildAuthorization 构造 WECHATPAY2-SHA256-RSA2048 请求签名头。
func (c *WechatPayClient) BuildAuthorization(method, pathAndQuery string, body []byte, timestamp int64, nonce string) (string, error) {
	if c == nil || c.PrivateKey == nil {
		return "", errors.New("微信支付商户私钥未初始化")
	}
	tsStr := strconv.FormatInt(timestamp, 10)
	message := method + "\n" + pathAndQuery + "\n" + tsStr + "\n" + nonce + "\n" + string(body) + "\n"
	sig, err := signRSA2SHA256(c.PrivateKey, []byte(message))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`WECHATPAY2-SHA256-RSA2048 mchid="%s",nonce_str="%s",timestamp="%s",serial_no="%s",signature="%s"`,
		c.MchID, nonce, tsStr, c.MchSerialNo, sig), nil
}

// CreateNativeOrder 调用 POST /v3/pay/transactions/native 返回二维码内容 code_url。
func (c *WechatPayClient) CreateNativeOrder(ctx context.Context, p WechatNativeOrderParams) (string, error) {
	if strings.TrimSpace(p.OutTradeNo) == "" {
		return "", errors.New("缺少商户订单号 out_trade_no")
	}
	if p.AmountMinor <= 0 {
		return "", errors.New("支付金额必须大于 0")
	}
	desc := strings.TrimSpace(p.Description)
	if desc == "" {
		desc = "套餐订阅"
	}
	reqPayload := map[string]any{
		"appid":        c.AppID,
		"mchid":        c.MchID,
		"description":  desc,
		"out_trade_no": strings.TrimSpace(p.OutTradeNo),
		"notify_url":   strings.TrimSpace(p.NotifyURL),
		"amount": map[string]any{
			"total":    p.AmountMinor,
			"currency": "CNY",
		},
	}
	bodyBytes, err := json.Marshal(reqPayload)
	if err != nil {
		return "", err
	}

	const apiPath = "/v3/pay/transactions/native"
	fullURL := strings.TrimRight(c.BaseURL, "/") + apiPath
	parsed, err := url.Parse(fullURL)
	if err != nil {
		return "", err
	}
	signPath := parsed.RequestURI()
	now := time.Now().UTC()
	if c.Now != nil {
		now = c.Now().UTC()
	}
	nonceBytes := make([]byte, 16)
	if _, err := rand.Read(nonceBytes); err != nil {
		return "", err
	}
	nonce := hex.EncodeToString(nonceBytes)
	authHeader, err := c.BuildAuthorization(http.MethodPost, signPath, bodyBytes, now.Unix(), nonce)
	if err != nil {
		return "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fullURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", authHeader)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Linketic/"+version.Version)

	cli := c.HTTPClient
	if cli == nil {
		cli = domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, nil)
	}
	resp, err := cli.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(respBody, &errResp)
		if errResp.Message != "" {
			return "", fmt.Errorf("wechat_api_error(%d:%s): %s", resp.StatusCode, errResp.Code, errResp.Message)
		}
		return "", fmt.Errorf("wechat_api_status_%d", resp.StatusCode)
	}
	var out struct {
		CodeURL string `json:"code_url"`
	}
	if err := json.Unmarshal(respBody, &out); err != nil {
		return "", fmt.Errorf("解析微信 Native 下单响应失败: %w", err)
	}
	if strings.TrimSpace(out.CodeURL) == "" {
		return "", errors.New("wechat_missing_code_url")
	}
	return strings.TrimSpace(out.CodeURL), nil
}

// VerifyCallbackSignature 校验微信支付 v3 回调签名与 5 分钟防重放窗口。
func (c *WechatPayClient) VerifyCallbackSignature(timestampStr, nonce, signatureB64, serial string, body []byte, now time.Time) error {
	if c == nil || c.PublicKey == nil {
		return errors.New("微信支付验签公钥未初始化")
	}
	tsStr := strings.TrimSpace(timestampStr)
	nc := strings.TrimSpace(nonce)
	sig := strings.TrimSpace(signatureB64)
	ser := strings.TrimSpace(serial)
	if tsStr == "" || nc == "" || sig == "" || ser == "" {
		return errors.New("缺少微信回调签名请求头")
	}
	if c.PublicKeyID != "" && ser != c.PublicKeyID {
		return fmt.Errorf("微信回调证书/公钥序列号不匹配：期望 %s，收到 %s", c.PublicKeyID, ser)
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return errors.New("微信回调时间戳无效")
	}
	diff := now.UTC().Sub(time.Unix(ts, 0).UTC())
	if diff < 0 {
		diff = -diff
	}
	if diff > wechatTimestampMaxSkew {
		return errors.New("微信回调时间戳超出 5 分钟防重放窗口")
	}
	message := tsStr + "\n" + nc + "\n" + string(body) + "\n"
	return verifyRSA2SHA256(c.PublicKey, []byte(message), sig)
}

// DecryptResource 使用 APIv3 密钥（AES-256-GCM）解密回调通知中的 resource 密文。
func (c *WechatPayClient) DecryptResource(associatedData, nonce, ciphertextB64 string) ([]byte, error) {
	if c == nil || len(c.APIV3Key) != 32 {
		return nil, errors.New("微信支付 APIv3 密钥未正确配置")
	}
	ct, err := base64.StdEncoding.DecodeString(strings.TrimSpace(ciphertextB64))
	if err != nil {
		return nil, errors.New("密文 Base64 格式无效")
	}
	block, err := aes.NewCipher(c.APIV3Key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonceBytes := []byte(nonce)
	if len(nonceBytes) != gcm.NonceSize() {
		return nil, fmt.Errorf("nonce 长度无效（期望 %d 字节，实际 %d 字节）", gcm.NonceSize(), len(nonceBytes))
	}
	plain, err := gcm.Open(nil, nonceBytes, ct, []byte(associatedData))
	if err != nil {
		return nil, fmt.Errorf("AES-256-GCM 解密失败: %w", err)
	}
	return plain, nil
}
