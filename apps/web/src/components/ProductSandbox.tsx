import { useEffect, useState } from "react";
import { Button, Field, Select, StatusBadge, TextArea, TextInput } from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

export interface ProductSandboxProps {
  mode: "links" | "files" | "text" | "bio";
}

export function ProductSandbox({ mode }: ProductSandboxProps) {
  const [shortHost, setShortHost] = useState("s.example.com");
  const [urlVal, setUrlVal] = useState("https://example.com/launch?utm=guide");
  const [slugVal, setSlugVal] = useState("docs-demo");
  const [fileSizeMb, setFileSizeMb] = useState("12");
  const [textFormat, setTextFormat] = useState<"plain" | "markdown" | "json">("markdown");
  const [textVal, setTextVal] = useState("# 会议纪要\n- 确认发布时间\n- 准备分享链接");
  const [bioTitle, setBioTitle] = useState("林越 · 产品笔记");
  const [bioLayout, setBioLayout] = useState<"list" | "grid_2col">("list");

  useEffect(() => {
    const host = getRuntimeConfig().shortHost;
    if (host) setShortHost(host);
  }, []);

  const reset = () => {
    setUrlVal("https://example.com/launch?utm=guide");
    setSlugVal("docs-demo");
    setFileSizeMb("12");
    setTextFormat("markdown");
    setTextVal("# 会议纪要\n- 确认发布时间\n- 准备分享链接");
    setBioTitle("林越 · 产品笔记");
    setBioLayout("list");
  };

  const cleanSlug = slugVal.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "").slice(0, 64) || "sample";
  const parsedSize = Number(fileSizeMb);
  const sizeValid = Number.isFinite(parsedSize) && parsedSize > 0 && parsedSize <= 5000;
  let jsonOk = true;
  if (mode === "text" && textFormat === "json") {
    try {
      JSON.parse(textVal);
    } catch {
      jsonOk = false;
    }
  }

  return (
    <div className="sandbox-card">
      <div className="sandbox-head">
        <StatusBadge tone="brand" icon="info" label="可重置本地沙箱" reason="不发送任何网络请求" />
        <Button variant="ghost" size="sm" onClick={reset}>
          重置示例
        </Button>
      </div>

      {mode === "links" ? (
        <div className="two-col-grid">
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Field label="目标网址">
              {(props) => (
                <TextInput {...props} value={urlVal} onChange={(e) => setUrlVal(e.target.value)} />
              )}
            </Field>
            <Field label="自定义别名" help={`规范化结果：${cleanSlug}`}>
              {(props) => (
                <TextInput {...props} value={slugVal} onChange={(e) => setSlugVal(e.target.value)} />
              )}
            </Field>
          </div>
          <div className="composer-preview" style={{ justifyContent: "center" }}>
            <span style={{ fontSize: 13, color: "var(--muted)" }}>示例短链预览</span>
            <code className="lk-mono" style={{ fontSize: 15, fontWeight: 600, wordBreak: "break-all" }}>
              https://{shortHost}/{cleanSlug}
            </code>
            <span style={{ fontSize: 12, color: "var(--muted)" }}>
              修改目标后旧跳转将停发并重新进入安全审核，二维码无需更换。
            </span>
          </div>
        </div>
      ) : null}

      {mode === "files" ? (
        <div className="two-col-grid">
          <Field label="模拟文件大小（MB）" help="十进制换算，用于演示不同套餐单文件上限。">
            {(props) => (
              <TextInput
                {...props}
                type="number"
                min="1"
                max="5000"
                value={fileSizeMb}
                onChange={(e) => setFileSizeMb(e.target.value)}
              />
            )}
          </Field>
          <div className="composer-preview">
            {sizeValid ? (
              <>
                <span style={{ fontSize: 13, color: "var(--muted)" }}>按套餐单文件上限估算：</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <StatusBadge tone={parsedSize <= 25 ? "ok" : "warn"} label={`Free (25MB)：${parsedSize <= 25 ? "允许" : "超限"}`} />
                  <StatusBadge tone={parsedSize <= 200 ? "ok" : "warn"} label={`Lite (200MB)：${parsedSize <= 200 ? "允许" : "超限"}`} />
                  <StatusBadge tone={parsedSize <= 2000 ? "ok" : "warn"} label={`Pro (2GB)：${parsedSize <= 2000 ? "允许" : "超限"}`} />
                  <StatusBadge tone={parsedSize <= 5000 ? "ok" : "warn"} label={`Business (5GB)：${parsedSize <= 5000 ? "允许" : "超限"}`} />
                </div>
              </>
            ) : (
              <span style={{ fontSize: 13, color: "var(--danger)" }}>请输入 1 至 5000 之间的有效数值。</span>
            )}
          </div>
        </div>
      ) : null}

      {mode === "text" ? (
        <div className="two-col-grid">
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Field label="文本格式">
              {(props) => (
                <Select
                  {...props}
                  value={textFormat}
                  onChange={(e) => setTextFormat(e.target.value as "plain" | "markdown" | "json")}
                >
                  <option value="plain">纯文本</option>
                  <option value="markdown">Markdown</option>
                  <option value="json">JSON</option>
                </Select>
              )}
            </Field>
            <Field
              label="示例正文"
              error={mode === "text" && textFormat === "json" && !jsonOk ? "JSON 格式有误，请修正后再试。" : undefined}
              help={`当前字符数：${textVal.length} 字`}
            >
              {(props) => (
                <TextArea {...props} rows={4} value={textVal} onChange={(e) => setTextVal(e.target.value)} />
              )}
            </Field>
          </div>
          <div className="composer-preview">
            <span style={{ fontSize: 13, color: "var(--muted)" }}>安全策略预览</span>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--fg)" }}>
              格式：<strong>{textFormat}</strong>。服务端加密保存正文，访客端拒绝执行脚本、事件属性与未授权远程图片。若开启「阅后即焚」，仅首次确认消费返回明文。
            </p>
          </div>
        </div>
      ) : null}

      {mode === "bio" ? (
        <div className="two-col-grid">
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Field label="示例主页标题">
              {(props) => (
                <TextInput {...props} value={bioTitle} onChange={(e) => setBioTitle(e.target.value)} />
              )}
            </Field>
            <Field label="布局预设">
              {(props) => (
                <Select
                  {...props}
                  value={bioLayout}
                  onChange={(e) => setBioLayout(e.target.value as "list" | "grid_2col")}
                >
                  <option value="list">单列列表（list）</option>
                  <option value="grid_2col">双列网格（grid_2col，手机自动退一列）</option>
                </Select>
              )}
            </Field>
          </div>
          <div className="bio-phone-card" style={{ padding: 16 }}>
            <div className="bio-avatar">{(bioTitle.trim().charAt(0) || "L").toUpperCase()}</div>
            <p className="bio-name">{bioTitle.trim() || "未命名主页"}</p>
            <div
              style={{
                width: "100%",
                display: "grid",
                gridTemplateColumns: bioLayout === "grid_2col" ? "repeat(2, minmax(0, 1fr))" : "1fr",
                gap: 8,
              }}
            >
              <div className="bio-link-pill">官网</div>
              <div className="bio-link-pill">文档</div>
            </div>
            <span style={{ fontSize: 12, color: "var(--muted)" }}>由 Linketic 强力驱动（付费套餐可隐藏）</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
