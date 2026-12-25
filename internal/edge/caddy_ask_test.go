package edge

import (
	"testing"
)

func TestIsAllowedCaddyAskSource(t *testing.T) {
	if !isAllowedCaddyAskSource("127.0.0.1:12345", "") {
		t.Fatal("回环 IPv4 应允许调用 caddy/ask")
	}
	if !isAllowedCaddyAskSource("[::1]:12345", "") {
		t.Fatal("回环 IPv6 应允许调用 caddy/ask")
	}
	if isAllowedCaddyAskSource("203.0.113.5:80", "10.0.0.0/8") {
		t.Fatal("公网非白名单 IP 必须拒绝")
	}
	if !isAllowedCaddyAskSource("10.2.3.4:5555", "10.0.0.0/8,172.16.0.0/12") {
		t.Fatal("CIDR 白名单内网地址应允许")
	}
}
