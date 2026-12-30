import { useEffect, useState } from "react";
import { Icon, QrCodeSvg } from "@linketic/ui";
import { getRuntimeConfig } from "../lib/runtimeConfig";

export interface ProductHeroDemoProps {
  mode: "links" | "files" | "text" | "bio";
}

const POSTER_TARGETS = [
  {
    id: "launch",
    label: "首发活动页",
    target: "https://example.com/campaign/launch",
    note: "演示目标 A：海报印制期指向首发主活动页。",
  },
  {
    id: "replay",
    label: "会后回放页",
    target: "https://example.com/campaign/replay",
    note: "演示目标 B：活动收尾后改为回放页，左侧二维码保持同一编码。",
  },
] as const;

/**
 * 产品能力四页的首屏专属交互演示卡（纯本地演练，零网络上报、不触发真实跳转或销毁）
 */
export function ProductHeroDemo({ mode }: ProductHeroDemoProps) {
  const [shortHost, setShortHost] = useState("s.example.com");
  const [targetId, setTargetId] = useState<"launch" | "replay">("launch");
  const [fileShared, setFileShared] = useState(true);
  const [burnState, setBurnState] = useState<"sealed" | "revealed" | "destroyed">("sealed");
  const [bioView, setBioView] = useState<"published" | "draft">("published");
  const [bioTheme, setBioTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    const host = getRuntimeConfig().shortHost;
    if (host) setShortHost(host);
  }, []);

  if (mode === "links") {
    const fixedShortUrl = `https://${shortHost}/poster-q4`;
    const activeTarget = POSTER_TARGETS.find((t) => t.id === targetId) ?? POSTER_TARGETS[0];
    return (
      <aside className="ph-demo ph-demo-cobalt" aria-label="同一二维码切换目标落地页演示">
        <div className="ph-demo-head">
          <span className="ph-demo-title">同一短链 · 切换演示目标</span>
          <span className="site-tag site-tag-brand">演示态</span>
        </div>

        <div className="ph-links-layout">
          <div className="ph-qr-card">
            <div className="ph-qr-box">
              <QrCodeSvg
                value={fixedShortUrl}
                size={104}
                quietZone={4}
                fgColor="#0b1224"
                bgColor="transparent"
                ariaLabel={`固定二维码，始终编码 ${fixedShortUrl}`}
              />
            </div>
            <code className="lk-mono ph-short-code">{shortHost}/poster-q4</code>
            <span className="ph-qr-hint">二维码编码固定不变</span>
          </div>

          <div className="ph-links-targets">
            <div className="ph-seg" role="group" aria-label="切换演示落地页">
              {POSTER_TARGETS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="ph-seg-btn"
                  aria-pressed={targetId === item.id}
                  onClick={() => setTargetId(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="ph-target-readout" key={activeTarget.id}>
              <span className="ph-meta-label">当前跳转目的地</span>
              <code className="lk-mono ph-target-url">{activeTarget.target}</code>
              <p className="ph-target-note">{activeTarget.note}</p>
            </div>

            <div className="ph-inline-note">
              <Icon name="security" size={14} />
              <span>仅演练展示，非真实跳转；正式修改目标后将暂停旧跳转并重新审核。</span>
            </div>
          </div>
        </div>
      </aside>
    );
  }

  if (mode === "files") {
    return (
      <aside className="ph-demo ph-demo-cyan" aria-label="受控文件外链独立启停演示">
        <div className="ph-demo-head">
          <span className="ph-demo-title">客户交付包 · 外链状态演示</span>
          <span className={`site-tag ${fileShared ? "site-tag-ok" : "site-tag-warn"}`}>
            {fileShared ? "外链开启中" : "已暂停外链"}
          </span>
        </div>

        <div className="ph-file-box">
          <div className="ph-file-row">
            <span className="ph-file-icon" aria-hidden="true">
              <Icon name="file" size="inline" />
            </span>
            <div className="ph-file-meta">
              <strong className="lk-mono">brand-guidelines-v3.zip</strong>
              <span className="lk-mono lk-tabular">48.6 MB · SHA-256 已校验 · 安全扫描通过</span>
            </div>
          </div>

          <div className="ph-file-divider" />

          <div className="ph-file-control">
            <div>
              <strong>公开下载外链</strong>
              <p key={fileShared ? "on" : "off"} className="ph-state-text">
                {fileShared
                  ? "访客可凭独立地址与密码下载，原文件保存在私有存储。"
                  : "外部下载已立即拦截并返回停用说明，原文件完好保留在空间内。"}
              </p>
            </div>
            <button
              type="button"
              className={`lk-btn lk-btn-sm ${fileShared ? "lk-btn-secondary" : "lk-btn-primary"}`}
              onClick={() => setFileShared((prev) => !prev)}
            >
              <span className="lk-btn-label">{fileShared ? "暂停外链" : "恢复外链"}</span>
            </button>
          </div>
        </div>

        <div className="ph-inline-note">
          <Icon name="security" size={14} />
          <span>本地状态演练，不会上传真实文件或触发外部下载。</span>
        </div>
      </aside>
    );
  }

  if (mode === "text") {
    return (
      <aside className="ph-demo ph-demo-indigo" aria-label="阅后即焚确认与销毁三态演示">
        <div className="ph-demo-head">
          <span className="ph-demo-title">一次性凭据 · 防误触流程演示</span>
          <span
            className={`site-tag ${
              burnState === "destroyed"
                ? "site-tag-danger"
                : burnState === "revealed"
                  ? "site-tag-ok"
                  : "site-tag-warn"
            }`}
          >
            {burnState === "sealed"
              ? "加密封存"
              : burnState === "revealed"
                ? "已解锁 · 仅一次"
                : "已销毁"}
          </span>
        </div>

        <div className="ph-burn-steps" aria-label="阅后即焚状态进度">
          <span className={`ph-burn-step ${burnState === "sealed" ? "is-active" : "is-done"}`}>
            1. 确认页拦截预取
          </span>
          <span className={`ph-burn-step ${burnState === "revealed" ? "is-active" : burnState === "destroyed" ? "is-done" : ""}`}>
            2. 主动解锁查看
          </span>
          <span className={`ph-burn-step ${burnState === "destroyed" ? "is-danger" : ""}`}>
            3. 原子抹除密文
          </span>
        </div>

        <div className={`ph-burn-slot is-${burnState}`} key={burnState}>
          {burnState === "sealed" ? (
            <p className="ph-burn-msg">
              聊天工具或邮件网关自动抓取链接时，仅停留在确认页，不会消耗阅读机会。
            </p>
          ) : burnState === "revealed" ? (
            <code className="lk-mono ph-burn-secret">
              维护窗口：周六 02:00–02:30 (UTC) · 临时口令示例：DEMO-ONLY-9X2K
            </code>
          ) : (
            <p className="ph-burn-msg is-destroyed">
              密文已从模拟状态中永久移除，再次打开统一提示「内容已不存在」。
            </p>
          )}
        </div>

        <div className="ph-burn-actions">
          {burnState === "sealed" ? (
            <button
              type="button"
              className="lk-btn lk-btn-primary lk-btn-sm"
              onClick={() => setBurnState("revealed")}
            >
              <span className="lk-btn-label">模拟确认并解锁</span>
            </button>
          ) : burnState === "revealed" ? (
            <button
              type="button"
              className="lk-btn lk-btn-danger lk-btn-sm"
              onClick={() => setBurnState("destroyed")}
            >
              <span className="lk-btn-label">阅读完毕 · 销毁密文</span>
            </button>
          ) : (
            <button
              type="button"
              className="lk-btn lk-btn-secondary lk-btn-sm"
              onClick={() => setBurnState("sealed")}
            >
              <span className="lk-btn-label">重置演练</span>
            </button>
          )}
          <span className="ph-inline-caption">纯本地演练 · 不发送或销毁真实数据</span>
        </div>
      </aside>
    );
  }

  return (
    <aside className="ph-demo ph-demo-indigo" aria-label="个人主页草稿与线上版本隔离演示">
      <div className="ph-demo-head">
        <span className="ph-demo-title">草稿隔离 · 实时切换预览</span>
        <div className="ph-seg ph-seg-compact" role="group" aria-label="切换主页主题">
          <button
            type="button"
            className="ph-seg-btn"
            aria-pressed={bioTheme === "light"}
            onClick={() => setBioTheme("light")}
          >
            浅色
          </button>
          <button
            type="button"
            className="ph-seg-btn"
            aria-pressed={bioTheme === "dark"}
            onClick={() => setBioTheme("dark")}
          >
            深色
          </button>
        </div>
      </div>

      <div className="ph-seg ph-seg-full" role="group" aria-label="切换线上版或草稿版">
        <button
          type="button"
          className="ph-seg-btn"
          aria-pressed={bioView === "published"}
          onClick={() => setBioView("published")}
        >
          已发布线上版
        </button>
        <button
          type="button"
          className="ph-seg-btn"
          aria-pressed={bioView === "draft"}
          onClick={() => setBioView("draft")}
        >
          编辑中草稿（未上线）
        </button>
      </div>

      <div className={`ph-bio-card ${bioTheme === "dark" ? "is-dark" : "is-light"}`} key={`${bioView}-${bioTheme}`}>
        <div className="ph-bio-top">
          <span className="ph-bio-avatar" aria-hidden="true">林</span>
          <div className="ph-bio-meta">
            <strong>{bioView === "published" ? "林越 · 产品笔记" : "林越 · 春季专栏合集"}</strong>
            <span>{bioView === "published" ? "线上访客当前可见" : "仅工作空间内预览，可随时回滚"}</span>
          </div>
          <span className={`site-tag ${bioView === "published" ? "site-tag-ok" : "site-tag-brand"}`}>
            {bioView === "published" ? "已发布" : "草稿"}
          </span>
        </div>
        <div className="ph-bio-links">
          <span>{bioView === "published" ? "产品更新说明" : "新课程预约入口（待发布）"}</span>
          <span>公开工具清单</span>
          <span>{bioView === "published" ? "联系与商务合作" : "受控资料下载卡（已关联）"}</span>
        </div>
      </div>
    </aside>
  );
}
