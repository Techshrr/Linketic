package storage

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
)

// ErrNotFound 表示对象在私有桶中不存在。
var ErrNotFound = errors.New("对象不存在")

// ErrRangeNotSatisfiable 表示请求的单段 Range 超出对象范围。
var ErrRangeNotSatisfiable = errors.New("请求范围不可满足")

// Config 描述 S3/MinIO 私有对象存储连接参数。
type Config struct {
	Endpoint       string
	PublicEndpoint string
	Region         string
	Bucket         string
	AccessKey      string
	SecretKey      string
}

// EffectivePresignEndpoint 返回浏览器预签名上传优先使用的公网端点，未配置时回退至内网 Endpoint。
func (c Config) EffectivePresignEndpoint() string {
	if ep := strings.TrimRight(strings.TrimSpace(c.PublicEndpoint), "/"); ep != "" {
		return ep
	}
	return strings.TrimRight(strings.TrimSpace(c.Endpoint), "/")
}

// ConfigFromEnv 从环境变量读取私有对象存储配置。
func ConfigFromEnv(defaultEndpoint, defaultBucket, defaultRegion string) Config {
	ep := firstNonEmpty(os.Getenv("S3_ENDPOINT"), defaultEndpoint)
	pubEP := strings.TrimRight(strings.TrimSpace(os.Getenv("S3_PUBLIC_ENDPOINT")), "/")
	if pubEP == "" {
		if pubHost := strings.TrimRight(strings.TrimSpace(os.Getenv("S3_PUBLIC_HOST")), "/"); pubHost != "" {
			lh := strings.ToLower(pubHost)
			if strings.HasPrefix(lh, "https://") || strings.HasPrefix(lh, "http://") {
				pubEP = pubHost
			} else {
				scheme := "https"
				if strings.HasPrefix(strings.ToLower(strings.TrimSpace(os.Getenv("APP_ORIGIN"))), "http://") {
					scheme = "http"
				}
				pubEP = scheme + "://" + pubHost
			}
		}
	}
	bucket := firstNonEmpty(os.Getenv("S3_PRIVATE_BUCKET"), defaultBucket)
	region := firstNonEmpty(os.Getenv("S3_REGION"), defaultRegion, "us-east-1")
	ak := firstNonEmpty(os.Getenv("S3_ACCESS_KEY_ID"), os.Getenv("S3_ACCESS_KEY"), os.Getenv("MINIO_ROOT_USER"))
	sk := firstNonEmpty(os.Getenv("S3_SECRET_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY"), os.Getenv("MINIO_ROOT_PASSWORD"))
	return Config{
		Endpoint:       strings.TrimRight(strings.TrimSpace(ep), "/"),
		PublicEndpoint: pubEP,
		Region:         strings.TrimSpace(region),
		Bucket:         strings.TrimSpace(bucket),
		AccessKey:      strings.TrimSpace(ak),
		SecretKey:      strings.TrimSpace(sk),
	}
}

// ObjectMeta 表示对象 HEAD/GET 元信息。
type ObjectMeta struct {
	ContentType   string
	ContentLength int64
	ContentRange  string
	ETag          string
	StatusCode    int
}

// Client 为基于纯 Go 标准库 SigV4 的最小私有 S3/MinIO 客户端（path-style）。
// 仅实现服务端所需能力：GetObject（支持单段 Range）、HeadObject、AbortMultipartUpload。
type Client struct {
	cfg        Config
	httpClient *http.Client
}

// NewClient 创建 S3/MinIO 客户端。
func NewClient(cfg Config) (*Client, error) {
	if cfg.Endpoint == "" {
		return nil, errors.New("缺少 S3_ENDPOINT")
	}
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("S3_ENDPOINT 格式无效")
	}
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	return &Client{
		cfg: cfg,
		httpClient: &http.Client{
			Timeout: 60 * time.Second,
		},
	}, nil
}

// Configured 返回是否具备访问凭据。
func (c *Client) Configured() bool {
	return c != nil && c.cfg.Endpoint != "" && c.cfg.AccessKey != "" && c.cfg.SecretKey != ""
}

// DefaultBucket 返回默认私有桶名。
func (c *Client) DefaultBucket() string {
	if c == nil {
		return ""
	}
	return c.cfg.Bucket
}

// HeadObject 查询私有对象元信息。
func (c *Client) HeadObject(ctx context.Context, bucket, objectKey string) (ObjectMeta, error) {
	req, err := c.newSignedRequest(ctx, http.MethodHead, bucket, objectKey, nil, "", nil)
	if err != nil {
		return ObjectMeta{}, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNotFound {
		return ObjectMeta{}, ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("S3 HeadObject 失败: status=%d", resp.StatusCode)
	}
	return ObjectMeta{
		ContentType:   resp.Header.Get("Content-Type"),
		ContentLength: resp.ContentLength,
		ETag:          resp.Header.Get("ETag"),
		StatusCode:    resp.StatusCode,
	}, nil
}

// GetObject 读取私有对象流，可选单段 Range 头。调用方必须关闭返回的 ReadCloser。
func (c *Client) GetObject(ctx context.Context, bucket, objectKey, rangeHeader string) (io.ReadCloser, ObjectMeta, error) {
	extra := map[string]string{}
	if strings.TrimSpace(rangeHeader) != "" {
		extra["Range"] = strings.TrimSpace(rangeHeader)
	}
	req, err := c.newSignedRequest(ctx, http.MethodGet, bucket, objectKey, nil, "", extra)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		cr := resp.Header.Get("Content-Range")
		_ = resp.Body.Close()
		return nil, ObjectMeta{ContentRange: cr, StatusCode: http.StatusRequestedRangeNotSatisfiable}, ErrRangeNotSatisfiable
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, fmt.Errorf("S3 GetObject 失败: status=%d", resp.StatusCode)
	}
	return resp.Body, ObjectMeta{
		ContentType:   resp.Header.Get("Content-Type"),
		ContentLength: resp.ContentLength,
		ContentRange:  resp.Header.Get("Content-Range"),
		ETag:          resp.Header.Get("ETag"),
		StatusCode:    resp.StatusCode,
	}, nil
}

// DeleteObject 幂等删除私有对象（204/200/404 均视为已删除）。
func (c *Client) DeleteObject(ctx context.Context, bucket, objectKey string) error {
	if strings.TrimSpace(objectKey) == "" {
		return nil
	}
	req, err := c.newSignedRequest(ctx, http.MethodDelete, bucket, objectKey, nil, "", nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("S3 DeleteObject 失败: status=%d", resp.StatusCode)
}

// AbortMultipartUpload 幂等终止未完成的分片上传（404/NoSuchUpload 视为已清理成功）。
func (c *Client) AbortMultipartUpload(ctx context.Context, bucket, objectKey, uploadID string) error {
	if strings.TrimSpace(uploadID) == "" {
		return nil
	}
	q := url.Values{}
	q.Set("uploadId", uploadID)
	req, err := c.newSignedRequest(ctx, http.MethodDelete, bucket, objectKey, q, "", nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("S3 AbortMultipartUpload 失败: status=%d", resp.StatusCode)
}

func (c *Client) newSignedRequest(ctx context.Context, method, bucket, objectKey string, query url.Values, payloadHash string, extraHeaders map[string]string) (*http.Request, error) {
	if bucket == "" {
		bucket = c.cfg.Bucket
	}
	if bucket == "" || strings.TrimSpace(objectKey) == "" {
		return nil, errors.New("bucket 与 object_key 不能为空")
	}
	cleanKey := strings.TrimLeft(objectKey, "/")
	baseURL, err := url.Parse(c.cfg.Endpoint)
	if err != nil {
		return nil, err
	}
	rawPath := "/" + bucket + "/" + encodeS3Path(cleanKey)
	target := &url.URL{
		Scheme:   baseURL.Scheme,
		Host:     baseURL.Host,
		Path:     "/" + bucket + "/" + cleanKey,
		RawPath:  rawPath,
		RawQuery: canonicalQueryString(query),
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Host = baseURL.Host

	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	if payloadHash == "" {
		payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" // empty SHA-256
	}
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}

	signHeaders := map[string]string{
		"host":                 baseURL.Host,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date":           amzDate,
	}
	for k, v := range extraHeaders {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "range" {
			signHeaders[lk] = strings.TrimSpace(v)
		}
	}
	headerKeys := make([]string, 0, len(signHeaders))
	for k := range signHeaders {
		headerKeys = append(headerKeys, k)
	}
	sort.Strings(headerKeys)

	var canonHeaders strings.Builder
	for _, k := range headerKeys {
		canonHeaders.WriteString(k)
		canonHeaders.WriteByte(':')
		canonHeaders.WriteString(signHeaders[k])
		canonHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(headerKeys, ";")

	canonicalReq := strings.Join([]string{
		method,
		rawPath,
		target.RawQuery,
		canonHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, c.cfg.Region)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256Hex([]byte(canonicalReq)),
	}, "\n")

	signingKey := deriveSigningKey(c.cfg.SecretKey, dateStamp, c.cfg.Region, "s3")
	sig := hex.EncodeToString(hmacSHA256(signingKey, []byte(stringToSign)))
	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		c.cfg.AccessKey, scope, signedHeaders, sig)
	req.Header.Set("Authorization", authHeader)
	return req, nil
}

func encodeS3Path(key string) string {
	segs := strings.Split(key, "/")
	for i, s := range segs {
		segs[i] = awsURIEscape(s)
	}
	return strings.Join(segs, "/")
}

func canonicalQueryString(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var parts []string
	for _, k := range keys {
		vals := append([]string(nil), q[k]...)
		sort.Strings(vals)
		for _, v := range vals {
			parts = append(parts, awsURIEscape(k)+"="+awsURIEscape(v))
		}
	}
	return strings.Join(parts, "&")
}

func awsURIEscape(s string) string {
	escaped := url.QueryEscape(s)
	escaped = strings.ReplaceAll(escaped, "+", "%20")
	escaped = strings.ReplaceAll(escaped, "*", "%2A")
	escaped = strings.ReplaceAll(escaped, "%7E", "~")
	return escaped
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func deriveSigningKey(secret, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secret), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	return hmacSHA256(kService, []byte("aws4_request"))
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
