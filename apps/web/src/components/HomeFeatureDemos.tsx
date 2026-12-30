import { useEffect, useState } from "react";
import { Icon, QrCodeSvg } from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

/* 1. 动态短链改目标不换码演示（含 302 路径 SVG 脉冲流光动画与滑动胶囊） */
const LINK_TARGETS = [
  {
    id: "spring",
    label: "春季活动页",
    shortPath: "/spring",
    target: "https://example.com/spring-2026",
    routeCode: "302",
    note: "演示态 · 安全检测通过后，同一二维码即刻指向春季落地页。",
  },
  {
    id: "summer",
    label: "夏季发布页",
    shortPath: "/summer",
    target: "https://example.com/summer-v2",
    routeCode: "302",
    note: "演示态 · 目标变更后重新审核，原海报二维码无需更换重印。",
  },
] as const;

export function DynamicLinkDemo() {
  const [targetId, setTargetId] = useState<"spring" | "summer">("spring");
  const [shortHost, setShortHost] = useState("s.example.com");
  const currentIdx = LINK_TARGETS.findIndex((item) => item.id === targetId);
  const current = LINK_TARGETS[currentIdx >= 0 ? currentIdx : 0] ?? LINK_TARGETS[0];

  useEffect(() => {
    const host = getRuntimeConfig().shortHost;
    if (host) setShortHost(host);
  }, []);

  return (
    <div className="demo-stage-frame demo-stage-indigo">
      <div className="demo-stage-grid" aria-hidden="true" />
      <div className="micro-demo" aria-label="动态短链改目标不换码演示">
        <div className="micro-demo-chrome">
          <span className="micro-demo-title lk-mono">
            <span className="micro-demo-status-dot" aria-hidden="true" />
            <span>短链规则 · 实时演示</span>
          </span>
          <div
            className="micro-demo-seg micro-demo-seg-sliding"
            role="group"
            aria-label="选择演示目标地址"
            style={{ ["--seg-idx" as string]: Math.max(0, currentIdx) }}
          >
            <span className="micro-demo-seg-thumb" aria-hidden="true" />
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

        {/* 302 路由路径脉冲流光可视化 */}
        <div className="micro-route-flow" aria-hidden="true">
          <div className="micro-route-node">
            <span className="micro-route-node-k">对外短链</span>
            <span className="micro-route-node-v lk-mono">{shortHost}/launch</span>
          </div>
          <div className="micro-route-track">
            <svg viewBox="0 0 120 28" className="micro-route-svg" preserveAspectRatio="none">
              <line x1="2" y1="14" x2="118" y2="14" className="micro-route-base-line" />
              <line
                key={current.id}
                x1="2"
                y1="14"
                x2="118"
                y2="14"
                className={`micro-route-pulse-line is-${current.id}`}
              />
            </svg>
            <span className="micro-route-badge lk-mono">{current.routeCode}</span>
          </div>
          <div className={`micro-route-node micro-route-node-dest is-${current.id}`}>
            <span className="micro-route-node-k">目标落地页</span>
            <span key={current.id} className="micro-route-node-v lk-mono micro-demo-fade">
              example.com{current.shortPath}
            </span>
          </div>
        </div>

        <div className="micro-demo-split">
          <div className="micro-demo-rows">
            <div className="micro-demo-row">
              <span className="micro-demo-k">对外短链</span>
              <span className="micro-demo-v lk-mono micro-demo-accent">{shortHost}/launch</span>
            </div>
            <div className="micro-demo-row">
              <span className="micro-demo-k">当前目标</span>
              <span
                key={current.id}
                className="micro-demo-v lk-mono micro-demo-fade"
                title={current.target}
              >
                {current.target}
              </span>
            </div>
            <div className="micro-demo-row">
              <span className="micro-demo-k">分发状态</span>
              <span className="site-tag site-tag-ok">已发布 · 可访问</span>
            </div>
            <div className="micro-status-strip">
              <span className="micro-status-pill lk-mono">{current.routeCode} 动态</span>
              <span className="micro-status-sep" aria-hidden="true" />
              <span key={`${current.id}-note`} className="micro-status-note micro-demo-fade">
                {current.note}
              </span>
            </div>
          </div>

          <div className="micro-qr-box">
            <div className="micro-qr-frame">
              <QrCodeSvg
                value={`https://${shortHost}/launch`}
                size={88}
                quietZone={4}
                fgColor="#0b1224"
                bgColor="transparent"
                ariaLabel={`演示短链二维码，固定编码 https://${shortHost}/launch，当前演示目标：${current.target}`}
              />
            </div>
            <span className="micro-qr-cap">同一短链 · 目标可变</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* 2. 文件对象与公开外链解耦演示（分片直传实时进度波纹 + 外链独立启停） */
export function FileDecoupleDemo() {
  const [shared, setShared] = useState(true);

  return (
    <div className="demo-stage-frame demo-stage-emerald">
      <div className="demo-stage-grid" aria-hidden="true" />
      <div className="micro-demo" aria-label="文件对象与公开外链解耦演示">
        <div className="micro-demo-chrome">
          <span className="micro-demo-title lk-mono">
            <span
              className={`micro-demo-status-dot${shared ? " is-live" : " is-paused"}`}
              aria-hidden="true"
            />
            <span>release-package-v1.zip</span>
          </span>
          <button
            type="button"
            className="lk-btn lk-btn-secondary lk-btn-sm"
            onClick={() => setShared((prev) => !prev)}
          >
            {shared ? "暂停外链" : "恢复分发"}
          </button>
        </div>

        <div className="micro-demo-rows">
          <div className={`micro-file-telemetry${shared ? " is-live" : " is-paused"}`}>
            <div className="micro-file-telemetry-head">
              <span className="micro-file-telemetry-name">
                <Icon name="file" size="inline" />
                <span>安全加密存储 · 分片直传 4/4</span>
              </span>
              <span className="micro-file-telemetry-size lk-mono lk-tabular">48.6 MB</span>
            </div>
            <div className="micro-chunk-bar" aria-hidden="true">
              <span className="is-done" style={{ ["--chunk-i" as string]: 0 }} />
              <span className="is-done" style={{ ["--chunk-i" as string]: 1 }} />
              <span className="is-done" style={{ ["--chunk-i" as string]: 2 }} />
              <span className="is-done" style={{ ["--chunk-i" as string]: 3 }} />
            </div>
            <div className="micro-file-telemetry-foot lk-mono">
              <span>SHA-256 校验通过</span>
              <span>安全扫描无风险</span>
            </div>
          </div>

          <div className="micro-file-link-card">
            <div className="micro-file-link-copy">
              <span className="micro-file-link-label">公开分享外链</span>
              <span
                key={shared ? "on" : "off"}
                className={`site-tag micro-demo-fade ${shared ? "site-tag-ok" : "site-tag-warn"}`}
              >
                {shared ? "允许访客下载" : "已暂停（外链失效）"}
              </span>
            </div>
            <p key={shared ? "on-note" : "off-note"} className="micro-demo-note micro-demo-fade">
              {shared
                ? "访客可通过独立分享地址下载；随时暂停不会删除原始文件。"
                : "公开访问已立即拦截返回说明页，原始文件仍完好保存在工作空间中。"}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

/* 3. 阅后即焚与个人主页双主题演示（防误触三态解锁/销毁 + 丝滑双主题切换） */
export function BurnAndBioDemo() {
  const [mode, setMode] = useState<"burn" | "bio">("burn");
  const [burnStep, setBurnStep] = useState<"sealed" | "revealed" | "destroyed">("sealed");
  const [bioTheme, setBioTheme] = useState<"light" | "dark">("light");

  return (
    <div className="demo-stage-frame demo-stage-amber">
      <div className="demo-stage-grid" aria-hidden="true" />
      <div className="micro-demo" aria-label="阅后即焚与个人主页双主题演示">
        <div className="micro-demo-chrome">
          <div
            className="micro-demo-seg micro-demo-seg-sliding"
            role="group"
            aria-label="选择演示功能"
            style={{ ["--seg-idx" as string]: mode === "burn" ? 0 : 1 }}
          >
            <span className="micro-demo-seg-thumb" aria-hidden="true" />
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
            <div
              className="micro-demo-seg micro-demo-seg-sliding"
              role="group"
              aria-label="切换主页预览主题"
              style={{ ["--seg-idx" as string]: bioTheme === "light" ? 0 : 1 }}
            >
              <span className="micro-demo-seg-thumb" aria-hidden="true" />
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
            <span
              className={`site-tag ${
                burnStep === "destroyed"
                  ? "site-tag-danger"
                  : burnStep === "revealed"
                    ? "site-tag-ok"
                    : "site-tag-warn"
              }`}
            >
              {burnStep === "destroyed"
                ? "已销毁"
                : burnStep === "revealed"
                  ? "已解锁 · 仅一次"
                  : "待确认"}
            </span>
          )}
        </div>

        {mode === "burn" ? (
          <div className="micro-demo-rows micro-demo-fade" key={`burn-${burnStep}`}>
            <div className="micro-burn-steps" aria-label="阅后即焚状态流转">
              <span
                className={`micro-burn-step ${
                  burnStep === "sealed" ? "is-active" : "is-done"
                }`}
              >
                加密封存
              </span>
              <span className="micro-burn-sep" aria-hidden="true" />
              <span
                className={`micro-burn-step ${
                  burnStep === "revealed"
                    ? "is-active"
                    : burnStep === "destroyed"
                      ? "is-done"
                      : "is-pending"
                }`}
              >
                确认解锁
              </span>
              <span className="micro-burn-sep" aria-hidden="true" />
              <span
                className={`micro-burn-step ${
                  burnStep === "destroyed" ? "is-danger" : "is-pending"
                }`}
              >
                密文抹除
              </span>
            </div>
            <div
              className={`micro-demo-text-slot is-${burnStep}`}
            >
              {burnStep === "destroyed" ? (
                <span className="micro-demo-burned">
                  密文已在首次查看后永久销毁，再次访问将显示「内容已不存在」。
                </span>
              ) : burnStep === "sealed" ? (
                <div className="micro-demo-sealed-mask">
                  <span className="micro-demo-cipher lk-mono" aria-hidden="true">
                    AES-256-GCM · ••••••••••••••••••••••••
                  </span>
                  <span className="micro-demo-sealed-hint">
                    已拦截聊天软件与邮件网关自动预取，须本人主动点击解锁。
                  </span>
                </div>
              ) : (
                <span className="lk-mono">
                  维护窗口：周六 02:00–02:30 (UTC)。请妥善记录后点击销毁密文。
                </span>
              )}
            </div>
            <div className="micro-demo-actions">
              {burnStep === "sealed" ? (
                <button
                  type="button"
                  className="lk-btn lk-btn-primary lk-btn-sm"
                  onClick={() => setBurnStep("revealed")}
                >
                  确认解锁查看一次
                </button>
              ) : burnStep === "revealed" ? (
                <button
                  type="button"
                  className="lk-btn lk-btn-danger lk-btn-sm"
                  onClick={() => setBurnStep("destroyed")}
                >
                  阅读完毕 · 立即销毁
                </button>
              ) : (
                <button
                  type="button"
                  className="lk-btn lk-btn-secondary lk-btn-sm"
                  onClick={() => setBurnStep("sealed")}
                >
                  重置演示
                </button>
              )}
              <span className="micro-demo-note">
                {burnStep === "sealed"
                  ? "防误触确认后才释放明文。"
                  : burnStep === "revealed"
                    ? "当前仅本次会话可见，点击立即抹除。"
                    : "密文已清空，不可再次恢复。"}
              </span>
            </div>
          </div>
        ) : (
          <div className={`micro-bio-stage${bioTheme === "dark" ? " is-dark" : ""}`}>
            <div
              className={`micro-bio-phone ${bioTheme === "dark" ? "is-dark" : "is-light"} micro-demo-fade`}
              key={`bio-${bioTheme}`}
            >
              <span className="micro-bio-notch" aria-hidden="true" />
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
          </div>
        )}
      </div>
    </div>
  );
}
