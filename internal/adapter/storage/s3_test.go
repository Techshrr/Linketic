package storage

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientSignsAndReadsRangeAndAborts(t *testing.T) {
	var sawAuth, sawRange, sawAbort, sawDelete bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
			sawAuth = true
		}
		if r.Method == http.MethodGet && r.Header.Get("Range") == "bytes=0-3" {
			sawRange = true
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Range", "bytes 0-3/10")
			w.Header().Set("ETag", `"abc"`)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("0123"))
			return
		}
		if r.Method == http.MethodDelete && r.URL.Query().Get("uploadId") == "u-123" {
			sawAbort = true
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodDelete && r.URL.Query().Get("uploadId") == "" {
			sawDelete = true
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Content-Length", "42")
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	c, err := NewClient(Config{
		Endpoint:  srv.URL,
		Region:    "us-east-1",
		Bucket:    "linketic-dev-private",
		AccessKey: "test-ak",
		SecretKey: "test-sk",
	})
	if err != nil {
		t.Fatal(err)
	}

	rc, meta, err := c.GetObject(context.Background(), "", "ws/obj/a.txt", "bytes=0-3")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(b) != "0123" || meta.StatusCode != http.StatusPartialContent {
		t.Fatalf("Range 读取失败: body=%q meta=%+v", string(b), meta)
	}
	if err := c.AbortMultipartUpload(context.Background(), "", "ws/obj/a.txt", "u-123"); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteObject(context.Background(), "", "ws/obj/a.txt"); err != nil {
		t.Fatal(err)
	}
	if !sawAuth || !sawRange || !sawAbort || !sawDelete {
		t.Fatalf("期望 auth/range/abort/delete 全命中，实际 %v/%v/%v/%v", sawAuth, sawRange, sawAbort, sawDelete)
	}
}

func TestConfigEffectivePresignEndpoint(t *testing.T) {
	c1 := Config{Endpoint: "http://minio:9000/", PublicEndpoint: "https://s3.linketic.com/"}
	if got := c1.EffectivePresignEndpoint(); got != "https://s3.linketic.com" {
		t.Fatalf("配置 PublicEndpoint 时应优先返回，实际=%q", got)
	}
	c2 := Config{Endpoint: "http://minio:9000/"}
	if got := c2.EffectivePresignEndpoint(); got != "http://minio:9000" {
		t.Fatalf("未配置 PublicEndpoint 时应回退 Endpoint，实际=%q", got)
	}
}
