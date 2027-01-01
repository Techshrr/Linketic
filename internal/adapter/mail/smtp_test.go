package mail

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"math/big"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
)

func selfSignedTLSConfig(t *testing.T) (*tls.Config, *x509.CertPool) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parsed)
	return &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}, pool
}

func testCatalog(t *testing.T) *Catalog {
	t.Helper()
	cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example", "app.linketic.example", "app.linketic.test"})
	if err != nil {
		t.Fatal(err)
	}
	return cat
}

func TestSMTPSenderStartTLSAndAuthPlain(t *testing.T) {
	serverTLS, clientPool := selfSignedTLSConfig(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	_, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)

	var (
		mu       sync.Mutex
		gotTLS   bool
		gotAuth  string
		gotFrom  string
		gotTo    string
		gotData  string
		srvError string
	)

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		rd := bufio.NewReader(conn)
		writeLine := func(s string) { _, _ = conn.Write([]byte(s + "\r\n")) }

		writeLine("220 mock.smtp.local ESMTP ready")
		inTLS := false
		for {
			line, err := rd.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimRight(line, "\r\n")
			upper := strings.ToUpper(line)
			switch {
			case strings.HasPrefix(upper, "EHLO"):
				writeLine("250-mock.smtp.local")
				if !inTLS {
					writeLine("250 STARTTLS")
				} else {
					writeLine("250 AUTH PLAIN")
				}
			case upper == "STARTTLS":
				writeLine("220 Ready to start TLS")
				tconn := tls.Server(conn, serverTLS)
				if err := tconn.Handshake(); err != nil {
					mu.Lock()
					srvError = err.Error()
					mu.Unlock()
					return
				}
				conn = tconn
				rd = bufio.NewReader(conn)
				inTLS = true
				mu.Lock()
				gotTLS = true
				mu.Unlock()
			case strings.HasPrefix(upper, "AUTH PLAIN "):
				mu.Lock()
				gotAuth = strings.TrimSpace(line[len("AUTH PLAIN "):])
				mu.Unlock()
				writeLine("235 2.7.0 Accepted")
			case strings.HasPrefix(upper, "MAIL FROM:"):
				mu.Lock()
				gotFrom = line
				mu.Unlock()
				writeLine("250 OK")
			case strings.HasPrefix(upper, "RCPT TO:"):
				mu.Lock()
				gotTo = line
				mu.Unlock()
				writeLine("250 OK")
			case upper == "DATA":
				writeLine("354 End data with <CR><LF>.<CR><LF>")
				var sb strings.Builder
				for {
					dl, err := rd.ReadString('\n')
					if err != nil {
						return
					}
					if dl == ".\r\n" || dl == ".\n" {
						break
					}
					sb.WriteString(dl)
				}
				mu.Lock()
				gotData = sb.String()
				mu.Unlock()
				writeLine("250 OK queued")
			case upper == "QUIT":
				writeLine("221 Bye")
				return
			default:
				writeLine("250 OK")
			}
		}
	}()

	cat := testCatalog(t)
	sender, err := NewSMTPSender(SMTPConfig{
		Host:      "127.0.0.1",
		Port:      port,
		Username:  "sender@example.com",
		Password:  "mock-app-pass",
		From:      "sender@example.com",
		StartTLS:  true,
		Catalog:   cat,
		TLSConfig: &tls.Config{RootCAs: clientPool, ServerName: "127.0.0.1"},
		Dialer:    &net.Dialer{Timeout: 5 * time.Second},
	})
	if err != nil {
		t.Fatalf("NewSMTPSender failed: %v", err)
	}
	if sender.Mode() != "smtp" {
		t.Fatalf("unexpected mode: %s", sender.Mode())
	}

	ref, err := sender.Send(context.Background(), Message{
		TemplateKey: "verify",
		To:          "user@example.com",
		ActionURL:   "https://app.linketic.test/verify?token=abc",
		Vars:        map[string]string{"brand": "Linketic", "expires": "24 小时"},
		MessageID:   "msg-smtp-1",
	})
	if err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	if ref != "msg-smtp-1" {
		t.Fatalf("unexpected ref: %s", ref)
	}

	mu.Lock()
	defer mu.Unlock()
	if srvError != "" {
		t.Fatalf("server TLS error: %s", srvError)
	}
	if !gotTLS {
		t.Fatal("expected STARTTLS upgrade")
	}
	wantAuth := base64.StdEncoding.EncodeToString([]byte("\x00sender@example.com\x00mock-app-pass"))
	if gotAuth != wantAuth {
		t.Fatalf("unexpected AUTH PLAIN payload: got %q want %q", gotAuth, wantAuth)
	}
	if !strings.Contains(gotFrom, "sender@example.com") || !strings.Contains(gotTo, "user@example.com") {
		t.Fatalf("unexpected envelope: from=%q to=%q", gotFrom, gotTo)
	}
	if !strings.Contains(gotData, "Message-ID: <msg-smtp-1@example.com>") {
		t.Fatalf("expected Message-ID with sender domain, got:\n%s", gotData)
	}
	if strings.Contains(gotData, "@linketic.test>") {
		t.Fatalf("Message-ID must not hardcode @linketic.test, got:\n%s", gotData)
	}
}

func TestNewSenderSMTPFactoryValidation(t *testing.T) {
	cat := testCatalog(t)
	// 环境总开关 ALLOW_REAL_EMAIL=false 时必须直接返回 BlockedSender（绝不构造真实 SMTP/SES 客户端）
	for _, mode := range []string{"smtp", "ses"} {
		bs, err := NewSender(config.Config{AppEnv: "production", MailMode: mode, AllowRealEmail: false}, cat)
		if err != nil {
			t.Fatalf("expected BlockedSender without error for mode=%s, got %v", mode, err)
		}
		if _, ok := bs.(*BlockedSender); !ok {
			t.Fatalf("expected *BlockedSender for mode=%s, got %T", mode, bs)
		}
		if _, err := bs.Send(context.Background(), Message{To: "u@example.com"}); !errors.Is(err, ErrRealEmailDisabled) {
			t.Fatalf("expected ErrRealEmailDisabled from BlockedSender, got %v", err)
		}
	}

	if _, err := NewSender(config.Config{AppEnv: "production", MailMode: "smtp", AllowRealEmail: true}, cat); err == nil {
		t.Fatal("expected error when SMTP_HOST missing")
	}
	if _, err := NewSender(config.Config{
		AppEnv:         "production",
		MailMode:       "smtp",
		AllowRealEmail: true,
		SMTPHost:       "smtp.example.com",
		SMTPPort:       587,
		SMTPUsername:   "noreply@example.com",
		SMTPStartTLS:   true,
	}, cat); err == nil {
		t.Fatal("expected error when SMTP_PASSWORD missing")
	}
	s, err := NewSender(config.Config{
		AppEnv:         "production",
		MailMode:       "smtp",
		AllowRealEmail: true,
		SMTPHost:       "smtp.example.com",
		SMTPPort:       587,
		SMTPUsername:   "noreply@example.com",
		SMTPPassword:   "mock-password",
		MailFrom:       "noreply@linketic.test",
		SMTPStartTLS:   true,
	}, cat)
	if err != nil {
		t.Fatalf("expected production smtp sender ok, got %v", err)
	}
	if s.Mode() != "smtp" {
		t.Fatalf("expected mode smtp, got %s", s.Mode())
	}
}
