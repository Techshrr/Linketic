package httpapi

import (
	"net/http"

	"github.com/linketic/linketic/internal/platform/httpx"
)

// 常用简体中文 Problem Details 响应辅助函数，统一对外错误结构。

// WriteBadRequest 返回 400 malformed_request。
func WriteBadRequest(w http.ResponseWriter, r *http.Request, detail string, fieldErrors map[string]string) {
	if detail == "" {
		detail = "请求格式不正确或包含不支持的参数，请检查后重试。"
	}
	httpx.WriteProblem(w, r, http.StatusBadRequest, "malformed_request", "请求无效", detail, fieldErrors)
}

// WriteUnauthorized 返回 401 session_expired。
func WriteUnauthorized(w http.ResponseWriter, r *http.Request, detail string) {
	if detail == "" {
		detail = "登录状态已失效或尚未登录，请重新登录后再试。"
	}
	httpx.WriteProblem(w, r, http.StatusUnauthorized, "session_expired", "需要身份验证", detail, nil)
}

// WriteInvalidCredentials 返回 401 invalid_credentials（用于账号密码不匹配或未验证登录失败）。
func WriteInvalidCredentials(w http.ResponseWriter, r *http.Request, detail string) {
	if detail == "" {
		detail = "邮箱或密码不正确。"
	}
	httpx.WriteProblem(w, r, http.StatusUnauthorized, "invalid_credentials", "邮箱或密码不正确", detail, nil)
}

// WriteForbidden 返回 403 forbidden。
func WriteForbidden(w http.ResponseWriter, r *http.Request, code, title, detail string) {
	if code == "" {
		code = "forbidden"
	}
	if title == "" {
		title = "无权执行此操作"
	}
	if detail == "" {
		detail = "当前身份或来源无权访问该资源。"
	}
	httpx.WriteProblem(w, r, http.StatusForbidden, code, title, detail, nil)
}

// WriteNotFound 返回 404 not_found。
func WriteNotFound(w http.ResponseWriter, r *http.Request) {
	httpx.WriteProblem(w, r, http.StatusNotFound, "not_found", "资源不存在", "请求的接口或资源不存在。", nil)
}

// WriteMethodNotAllowed 返回 405 method_not_allowed。
func WriteMethodNotAllowed(w http.ResponseWriter, r *http.Request) {
	httpx.WriteProblem(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "不支持的请求方法", "当前接口不支持该 HTTP 方法。", nil)
}

// WriteConflict 返回 409 冲突错误。
func WriteConflict(w http.ResponseWriter, r *http.Request, code, title, detail string) {
	httpx.WriteProblem(w, r, http.StatusConflict, code, title, detail, nil)
}

// WritePayloadTooLarge 返回 413 payload_too_large。
func WritePayloadTooLarge(w http.ResponseWriter, r *http.Request, detail string) {
	if detail == "" {
		detail = "请求体超过允许上限（1 MiB）。"
	}
	httpx.WriteProblem(w, r, http.StatusRequestEntityTooLarge, "payload_too_large", "请求体过大", detail, nil)
}

// WriteInternal 返回 500 internal_error（绝不返回堆栈或敏感内部细节）。
func WriteInternal(w http.ResponseWriter, r *http.Request) {
	httpx.WriteProblem(w, r, http.StatusInternalServerError, "internal_error", "服务内部错误", "服务暂时无法处理该请求，请凭请求编号联系支持。", nil)
}
