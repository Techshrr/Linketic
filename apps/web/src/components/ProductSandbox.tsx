import { useEffect, useState } from "react";
import { Button, Field, QrCodeSvg, Select, TextArea, TextInput } from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

export interface ProductSandboxProps {
  mode: "links" | "files" | "text" | "bio";
}

const TEXT_FORMAT_LABELS: Record<"plain" | "markdown" | "json", string> = {
  plain: "纯文本",
  markdown: "Markdown",
  json: "JSON",
};

export function ProductSandbox({ mode }: ProductSandboxProps) {
  const [shortHost, setShortHost] = useState("s.example.com");
  const [urlVal, setUrlVal] = useState("https://example.com/launch?utm=guide");
  const [slugVal, setSlugVal] = useState("docs-demo");
  const [fileSizeMb, setFileSizeMb] = useState("12");
  const [textFormat, setTextFormat] = useState<"plain" | "markdown" | "json">("markdown");
  const [textVal, setTextVal] = useState("# 会议纪要\n- 确认发布时间\n- 准备分享链接");
  const [burnEnabled, setBurnEnabled] = useState(true);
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
    setBurnEnabled(true);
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
        <div className="sandbox-head-info">
          <span className="site-tag site-tag-brand">交互体验预览</span>
          <span className="sandbox-output-hint">纯浏览器本地演练，零网络上报</span>
        </div>
        <Button variant="ghost" size="sm" onClick={reset}>
          重置示例
        </Button>
      </div>

      {mode === "links" ? (
        <div className="sandbox-split">
          <div className="sandbox-form-col">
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
          <div className="sandbox-output-col">
            <span className="sandbox-output-label">示例短链与二维码预览</span>
            <code className="lk-mono sandbox-output-code">
              https://{shortHost}/{cleanSlug}
            </code>
            <div className="sandbox-qr-row">
              <div className="sandbox-qr-frame">
                <QrCodeSvg
                  value={`https://${shortHost}/${cleanSlug}`}
                  size={84}
                  quietZone={4}
                  fgColor="#09090b"
                  bgColor="transparent"
                  ariaLabel={`示例短链二维码：https://${shortHost}/${cleanSlug}`}
                />
              </div>
              <span className="sandbox-output-hint">
                演示态仅在本地生成二维码；正式修改目标后旧跳转将暂停并重新进入安全审核，二维码编码无需更换。
              </span>
            </div>
          </div>
        </div>
      ) : null}

      {mode === "files" ? (
        <div className="sandbox-split">
          <div className="sandbox-form-col">
            <Field label="模拟文件大小（MB）" help="十进制换算，实时对照各版本单文件上传上限。">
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
          </div>
          <div className="sandbox-output-col">
            {sizeValid ? (
              <>
                <span className="sandbox-output-label">各版本单文件上传上限对照</span>
                <div className="sandbox-badge-row">
                  <span className={`site-tag ${parsedSize <= 25 ? "site-tag-ok" : "site-tag-warn"}`}>
                    {`免费版 25MB：${parsedSize <= 25 ? "支持" : "超限"}`}
                  </span>
                  <span className={`site-tag ${parsedSize <= 200 ? "site-tag-ok" : "site-tag-warn"}`}>
                    {`轻量版 200MB：${parsedSize <= 200 ? "支持" : "超限"}`}
                  </span>
                  <span className={`site-tag ${parsedSize <= 2000 ? "site-tag-ok" : "site-tag-warn"}`}>
                    {`专业版 2GB：${parsedSize <= 2000 ? "支持" : "超限"}`}
                  </span>
                  <span className={`site-tag ${parsedSize <= 5000 ? "site-tag-ok" : "site-tag-warn"}`}>
                    {`商业版 5GB：${parsedSize <= 5000 ? "支持" : "超限"}`}
                  </span>
                </div>
              </>
            ) : (
              <span className="sandbox-error-text">请输入 1 至 5000 之间的有效数值。</span>
            )}
          </div>
        </div>
      ) : null}

      {mode === "text" ? (
        <div className="sandbox-split">
          <div className="sandbox-form-col">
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
          <div className="sandbox-output-col">
            <span className="sandbox-output-label">安全策略预览</span>
            <label className="sandbox-toggle-row">
              <input
                type="checkbox"
                checked={burnEnabled}
                onChange={(e) => setBurnEnabled(e.target.checked)}
              />
              <span>开启「阅后即焚」（首次确认查看后销毁密文）</span>
            </label>
            <div className="sandbox-badge-row">
              <span className="site-tag site-tag-neutral">格式：{TEXT_FORMAT_LABELS[textFormat]}</span>
              {textFormat === "json" ? (
                <span className={`site-tag ${jsonOk ? "site-tag-ok" : "site-tag-danger"}`}>
                  {jsonOk ? "JSON 语法有效" : "JSON 语法有误"}
                </span>
              ) : null}
              <span className={`site-tag ${burnEnabled ? "site-tag-warn" : "site-tag-neutral"}`}>
                {burnEnabled ? "单次确认销毁" : "常规加密留存"}
              </span>
            </div>
            <p className="sandbox-output-desc">
              服务端加密保存正文，访客端拒绝执行脚本、事件属性与未授权远程图片。
              {burnEnabled ? "已开启阅后即焚，首次主动确认查看后立即抹除密文。" : "未开启阅后即焚，可在控制台随时手动撤销或设置过期时间。"}
            </p>
          </div>
        </div>
      ) : null}

      {mode === "bio" ? (
        <div className="sandbox-split">
          <div className="sandbox-form-col">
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
                  <option value="list">单列列表</option>
                  <option value="grid_2col">双列网格（移动端自动单列）</option>
                </Select>
              )}
            </Field>
          </div>
          <div className="sandbox-output-col sandbox-bio-wrap">
            <div className="bio-phone-card">
              <div className="bio-avatar">{(bioTitle.trim().charAt(0) || "L").toUpperCase()}</div>
              <p className="bio-name">{bioTitle.trim() || "未命名主页"}</p>
              <div
                className="bio-link-grid"
                data-layout={bioLayout}
              >
                <div className="bio-link-pill">官网</div>
                <div className="bio-link-pill">文档</div>
              </div>
              <span className="bio-brand-caption">由 Linketic 提供支持（付费版本可隐藏）</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
