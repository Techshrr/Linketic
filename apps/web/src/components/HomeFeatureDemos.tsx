import { useEffect, useState } from "react";
import { QrCodeSvg } from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

/* 1. 动态短链改目标不换码演示 */
const LINK_TARGETS = [
  {
    id: "spring",
    label: "春季活动页",
    target: "https://example.com/campaign/spring-2026",
    note: "已通过安全审核，扫码立即跳转至春季页面。",
  },
  {
    id: "summer",
    label: "夏季发布页",
    target: "https://example.com/release/summer-v2",
    note: "目标已更新并重新审核通过，原印刷二维码无需更换。",
  },
] as const;

export function DynamicLinkDemo() {
  const [targetId, setTargetId] = useState<"spring" | "summer">("spring");
  const [shortHost, setShortHost] = useState("s.example.com");
  const current = LINK_TARGETS.find((item) => item.id === targetId) ?? LINK_TARGETS[0];

  useEffect(() => {
    const host = getRuntimeConfig().shortHost;
    if (host) setShortHost(host);
  }, []);

  return (
    <div className="micro-demo" aria-label="动态短链改目标不换码演示">
      <div className="micro-demo-chrome">
        <div className="micro-demo-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <span className="micro-demo-title lk-mono">短链规则 · 实时演示</span>
        <div className="micro-demo-seg" role="group" aria-label="选择演示目标地址">
          {LINK_TARGETS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="micro-demo-seg-btn"
              aria-pressed={targetId === item.id}
              onClick={() => setTargetId(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="micro-demo-split">
        <div className="micro-demo-rows">
          <div className="micro-demo-row">
            <span className="micro-demo-k">对外短链</span>
            <span className="micro-demo-v lk-mono">{shortHost}/launch</span>
          </div>
          <div className="micro-demo-row">
            <span className="micro-demo-k">当前目标</span>
            <span key={current.id} className="micro-demo-v lk-mono micro-demo-fade">
              {current.target}
            </span>
          </div>
          <div className="micro-demo-row">
            <span className="micro-demo-k">分发状态</span>
            <span className="lk-status-dot-badge">
              <span className="lk-status-dot lk-status-dot-ok" aria-hidden="true" />
              <span>已发布 · 可访问</span>
            </span>
          </div>
          <p key={`${current.id}-note`} className="micro-demo-note micro-demo-fade">
            {current.note}
          </p>
        </div>

        <div className="micro-qr-box">
          <div className="micro-qr-frame">
            <QrCodeSvg
              value={current.target}
              size={84}
              quietZone={4}
              fgColor="#0b1224"
              bgColor="transparent"
              ariaLabel={`演示二维码，目标：${current.target}`}
            />
          </div>
          <span className="micro-qr-cap">真码可扫 · 目标可变</span>
        </div>
      </div>
    </div>
  );
}

/* 2. 文件对象与公开外链解耦演示 */
export function FileDecoupleDemo() {
  const [shared, setShared] = useState(true);

  return (
    <div className="micro-demo" aria-label="文件对象与公开外链解耦演示">
      <div className="micro-demo-chrome">
        <div className="micro-demo-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <span className="micro-demo-title lk-mono">release-package-v1.zip</span>
        <button
          type="button"
          className="lk-btn lk-btn-secondary lk-btn-sm"
          onClick={() => setShared((prev) => !prev)}
        >
          {shared ? "暂停外链" : "恢复分发"}
        </button>
      </div>

      <div className="micro-demo-rows">
        <div className="micro-demo-row">
          <span className="micro-demo-k">私有文件对象</span>
          <span className="lk-status-dot-badge">
            <span className="lk-status-dot lk-status-dot-ok" aria-hidden="true" />
            <span>已安全留存 · 48.6 MB</span>
          </span>
        </div>
        <div className="micro-demo-row">
          <span className="micro-demo-k">完整性与扫描</span>
          <span className="micro-demo-v">SHA-256 校验通过</span>
        </div>
        <div className="micro-demo-row">
          <span className="micro-demo-k">公开分享外链</span>
          <span key={shared ? "on" : "off"} className="lk-status-dot-badge micro-demo-fade">
            <span
              className={`lk-status-dot ${shared ? "lk-status-dot-ok" : "lk-status-dot-warn"}`}
              aria-hidden="true"
            />
            <span>{shared ? "允许访客下载" : "已暂停（外链失效）"}</span>
          </span>
        </div>
        <p key={shared ? "on-note" : "off-note"} className="micro-demo-note micro-demo-fade">
          {shared
            ? "访客可通过独立分享地址下载；随时暂停不会删除原始文件。"
            : "公开访问已立即拦截返回说明页，原始文件仍完好保存在工作空间中。"}
        </p>
      </div>
    </div>
  );
}

/* 3. 阅后即焚与个人主页双主题演示 */
export function BurnAndBioDemo() {
  const [mode, setMode] = useState<"burn" | "bio">("burn");
  const [consumed, setConsumed] = useState(false);
  const [bioTheme, setBioTheme] = useState<"light" | "dark">("light");

  return (
    <div className="micro-demo" aria-label="阅后即焚与个人主页双主题演示">
      <div className="micro-demo-chrome">
        <div className="micro-demo-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="micro-demo-seg" role="group" aria-label="选择演示功能">
          <button
            type="button"
            className="micro-demo-seg-btn"
            aria-pressed={mode === "burn"}
            onClick={() => setMode("burn")}
          >
            阅后即焚
          </button>
          <button
            type="button"
            className="micro-demo-seg-btn"
            aria-pressed={mode === "bio"}
            onClick={() => setMode("bio")}
          >
            主页双主题
          </button>
        </div>

        {mode === "bio" ? (
          <div className="micro-demo-seg" role="group" aria-label="切换主页预览主题">
            <button
              type="button"
              className="micro-demo-seg-btn"
              aria-pressed={bioTheme === "light"}
              onClick={() => setBioTheme("light")}
            >
              浅色
            </button>
            <button
              type="button"
              className="micro-demo-seg-btn"
              aria-pressed={bioTheme === "dark"}
              onClick={() => setBioTheme("dark")}
            >
              深色
            </button>
          </div>
        ) : (
          <span className="lk-status-dot-badge">
            <span
              className={`lk-status-dot ${consumed ? "lk-status-dot-danger" : "lk-status-dot-warn"}`}
              aria-hidden="true"
            />
            <span>{consumed ? "已销毁" : "待确认"}</span>
          </span>
        )}
      </div>

      {mode === "burn" ? (
        <div className="micro-demo-rows micro-demo-fade" key={`burn-${consumed}`}>
          <div className="micro-demo-text-slot">
            {consumed ? (
              <span className="micro-demo-burned">
                密文已在本次确认读取后从服务端永久抹除，再次访问将显示「内容已不存在」。
              </span>
            ) : (
              <span className="lk-mono">
                维护窗口：周六 02:00–02:30 (UTC)。请仅在确认接收后点击下方按钮。
              </span>
            )}
          </div>
          <div className="micro-demo-actions">
            {consumed ? (
              <button
                type="button"
                className="lk-btn lk-btn-secondary lk-btn-sm"
                onClick={() => setConsumed(false)}
              >
                重置演示
              </button>
            ) : (
              <button
                type="button"
                className="lk-btn lk-btn-primary lk-btn-sm"
                onClick={() => setConsumed(true)}
              >
                模拟读取一次
              </button>
            )}
            <span className="micro-demo-note">先经确认页，防止邮件预取误消费。</span>
          </div>
        </div>
      ) : (
        <div
          className={`micro-bio-preview micro-demo-fade ${bioTheme === "dark" ? "is-dark" : "is-light"}`}
          key={`bio-${bioTheme}`}
        >
          <div className="micro-bio-avatar" aria-hidden="true">
            林
          </div>
          <p className="micro-bio-name">林越 · 产品笔记</p>
          <p className="micro-bio-intro">整理工具评测、接口规范与公开文档，按主题查阅。</p>
          <div className="micro-bio-links">
            <span>产品更新说明</span>
            <span>接口文档入口</span>
            <span>联系与合作</span>
          </div>
        </div>
      )}
    </div>
  );
}
