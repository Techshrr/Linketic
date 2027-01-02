import { Icon } from "@linketic/ui";
import type { BioBlock, BioDoc } from "../../lib/apiM5";
import {
  contrastRatio,
  ensureReadableAccent,
  getBioThemeDefinition,
  pickContrastTextColor,
} from "../../lib/bioThemes";

function isBlockActive(blk: BioBlock): boolean {
  if (!blk.visible) return false;
  const now = Date.now();
  if (blk.start_at) {
    const t = Date.parse(blk.start_at);
    if (!Number.isNaN(t) && now < t) return false;
  }
  if (blk.end_at) {
    const t = Date.parse(blk.end_at);
    if (!Number.isNaN(t) && now >= t) return false;
  }
  return true;
}

function getButtonRadius(btnStyle: string | undefined, fallback: string): string {
  switch (btnStyle) {
    case "pill":
      return "999px";
    case "sharp":
      return "2px";
    case "rounded":
      return "10px";
    default:
      return fallback;
  }
}

export function BioPreview({
  doc,
  device,
}: {
  doc: BioDoc;
  device: "mobile" | "desktop";
}) {
  const def = getBioThemeDefinition(doc.theme.preset_id);
  const p = def.palette;
  const rawBrand = doc.theme.brand_color ?? p.accent;
  const safeAccent = ensureReadableAccent(rawBrand, p.surface, p.accent);
  const avatarFill =
    contrastRatio(rawBrand, p.surface) < 1.35 || contrastRatio(rawBrand, p.bg) < 1.35
      ? p.accent
      : rawBrand;
  const avatarInk = pickContrastTextColor(avatarFill);
  const btnRadius = getButtonRadius(
    doc.theme.button_style,
    def.id === "gallery_frame" || def.id === "photo_book" || def.id === "works_index" ? "0px" : "10px",
  );
  const isTwoCol = doc.theme.layout === "grid_2col" || doc.theme.layout === "bento";
  const fontFamily =
    def.fontKind === "serif"
      ? '"Songti SC","STSong","Noto Serif SC","SimSun",Georgia,serif'
      : 'system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';

  const visibleBlocks = doc.blocks.filter(isBlockActive);
  const isFullRow = (b: BioBlock) =>
    b.grid_span === 2 || b.type === "heading" || b.type === "divider" || b.type === "social_bar";
  const autoFull = new Array<boolean>(visibleBlocks.length).fill(false);
  if (isTwoCol) {
    let runStart = -1;
    visibleBlocks.forEach((b, i) => {
      if (isFullRow(b)) {
        if (runStart >= 0 && (i - runStart) % 2 === 1) autoFull[i - 1] = true;
        runStart = -1;
      } else if (runStart < 0) {
        runStart = i;
      }
    });
    if (runStart >= 0 && (visibleBlocks.length - runStart) % 2 === 1) {
      autoFull[visibleBlocks.length - 1] = true;
    }
  }

  const wrapperBg =
    def.id === "emerald_glow"
      ? "radial-gradient(ellipse 90% 45% at 50% 0%, rgba(16,185,129,0.22), transparent 70%), #06110e"
      : def.id === "sunset_mesh"
        ? "radial-gradient(ellipse 80% 50% at 15% 0%, rgba(253,186,116,0.5), transparent 60%), #fff3ea"
        : def.id === "glass_frost"
          ? "radial-gradient(circle at 18% 12%, rgba(147,197,253,0.6), transparent 44%), #dfe9f5"
          : p.bg;

  const avatarEl = doc.profile.avatar_url ? (
    <img
      src={doc.profile.avatar_url}
      alt={doc.profile.display_name}
      className="h-12 w-12 shrink-0 object-cover"
      style={{
        borderRadius:
          def.id === "gallery_frame" || def.id === "photo_book" || def.id === "works_index"
            ? "0px"
            : def.id === "podcast_show" || def.id === "bento_grid" || def.id === "business_card"
              ? "10px"
              : "999px",
        border: `1px solid ${p.border}`,
        background: p.surfaceAlt,
      }}
    />
  ) : (
    <div
      className="flex h-12 w-12 shrink-0 items-center justify-center text-base font-bold"
      style={{
        backgroundColor: avatarFill,
        color: avatarInk,
        borderRadius:
          def.id === "gallery_frame" || def.id === "photo_book" || def.id === "works_index"
            ? "0px"
            : def.id === "podcast_show" || def.id === "bento_grid" || def.id === "business_card"
              ? "10px"
              : "999px",
        border: def.id === "neo_brutal" ? "2px solid #111111" : `1px solid ${p.border}`,
      }}
    >
      {(doc.profile.display_name || "L").slice(0, 1).toUpperCase()}
    </div>
  );

  let cardOrdinal = 0;

  return (
    <div
      data-preview-theme={def.id}
      className={`w-full overflow-hidden border border-[var(--line-strong)] shadow-sm transition-[max-width,border-radius] duration-200 ${
        device === "mobile" ? "max-w-[348px] rounded-[28px]" : "max-w-[540px] rounded-[16px]"
      }`}
      style={{ background: wrapperBg, color: p.ink, fontFamily }}
    >
      {def.id === "club_notice" ? (
        <div
          className="h-2.5 w-full"
          style={{
            background: "repeating-linear-gradient(-45deg, #1e3a8a 0, #1e3a8a 10px, #f59e0b 10px, #f59e0b 20px)",
          }}
          aria-hidden="true"
        />
      ) : null}

      <div
        className="px-4 pb-6 pt-4"
        style={{
          borderLeft: def.id === "reading_list" ? `4px solid ${safeAccent}` : undefined,
          background:
            def.id === "paper_note"
              ? "repeating-linear-gradient(to bottom, transparent 0, transparent 25px, rgba(139,115,85,0.12) 25px, rgba(139,115,85,0.12) 26px), #fcfaf2"
              : undefined,
        }}
      >
        {device === "mobile" ? (
          <div
            className="mx-auto mb-3.5 h-1 w-12 rounded-full opacity-20"
            style={{ backgroundColor: def.isDark ? "#ffffff" : "#09090b" }}
            aria-hidden="true"
          />
        ) : null}

        {/* 独立预览头部 */}
        {def.id === "business_card" || def.id === "resume_sheet" || def.id === "product_catalog" || def.id === "works_index" ? (
          <div
            className="mb-4 flex items-center justify-between gap-3 rounded-lg border p-3 text-left"
            style={{
              background: p.surface,
              borderColor: def.id === "works_index" ? p.ink : p.border,
              borderTopColor: def.id === "business_card" ? safeAccent : undefined,
              borderTopWidth: def.id === "business_card" ? "4px" : "1px",
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="mb-0.5 text-[10px] font-semibold tracking-wider" style={{ color: safeAccent }}>
                {def.eyebrow}
              </div>
              <h3 className="truncate text-base font-bold">{doc.profile.display_name}</h3>
              {doc.profile.bio_text ? (
                <p className="mt-0.5 line-clamp-2 text-xs" style={{ color: p.muted }}>
                  {doc.profile.bio_text}
                </p>
              ) : null}
            </div>
            {avatarEl}
          </div>
        ) : def.id === "podcast_show" || def.id === "bento_grid" || def.id === "club_notice" || def.id === "event_schedule" || def.id === "music_album" ? (
          <div
            className="mb-4 flex items-center gap-3 rounded-xl border p-3 text-left"
            style={{ background: p.surface, borderColor: p.border }}
          >
            <div className="relative flex shrink-0 items-center">
              {avatarEl}
              {def.id === "music_album" ? (
                <span
                  aria-hidden="true"
                  className="-ml-6 h-11 w-11 rounded-full border border-white/20"
                  style={{
                    background: "repeating-radial-gradient(circle,#18181b 0 3px,#27272a 3px 5px)",
                  }}
                />
              ) : null}
            </div>
            <div className="min-w-0 flex-1">
              <div className="mb-0.5 text-[10px] font-semibold" style={{ color: safeAccent }}>
                {def.eyebrow}
              </div>
              <h3 className="truncate text-base font-bold">{doc.profile.display_name}</h3>
              {doc.profile.bio_text ? (
                <p className="mt-0.5 line-clamp-2 text-xs" style={{ color: p.muted }}>
                  {doc.profile.bio_text}
                </p>
              ) : null}
            </div>
          </div>
        ) : def.id === "neo_brutal" ? (
          <div
            className="mb-4 flex items-center gap-3 rounded border-2 p-3 text-left"
            style={{ background: "#fde047", borderColor: "#111111", boxShadow: "4px 4px 0 #111111" }}
          >
            {avatarEl}
            <div className="min-w-0 flex-1">
              <span className="mb-1 inline-block bg-[#111111] px-1.5 py-0.5 text-[10px] font-bold text-white">
                {def.eyebrow}
              </span>
              <h3 className="truncate text-base font-extrabold text-[#111111]">
                {doc.profile.display_name}
              </h3>
              {doc.profile.bio_text ? (
                <p className="mt-0.5 line-clamp-2 text-xs font-medium text-[#18181b]">
                  {doc.profile.bio_text}
                </p>
              ) : null}
            </div>
          </div>
        ) : def.id === "editorial_serif" || def.id === "paper_note" || def.id === "reading_list" ? (
          <div
            className="mb-4 border-b pb-3 text-left"
            style={{ borderColor: def.id === "editorial_serif" ? p.ink : p.border }}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              {avatarEl}
              <span
                className="rounded-[2px] border border-dashed px-2 py-0.5 text-[10px]"
                style={{ borderColor: p.border, color: p.muted }}
              >
                {def.eyebrow}
              </span>
            </div>
            <h3 className="text-lg font-bold">{doc.profile.display_name}</h3>
            {doc.profile.bio_text ? (
              <p className="mt-1 text-xs leading-relaxed" style={{ color: p.muted }}>
                {doc.profile.bio_text}
              </p>
            ) : null}
          </div>
        ) : (
          <div
            className={`mb-4 text-center ${
              def.id === "glass_frost" || def.id === "sunset_mesh"
                ? "rounded-2xl border p-4"
                : ""
            }`}
            style={{
              background:
                def.id === "glass_frost" || def.id === "sunset_mesh" ? p.surface : undefined,
              borderColor: p.border,
              borderTop: def.id === "sunset_mesh" ? `4px solid ${p.accent}` : undefined,
            }}
          >
            <div className="mb-2 flex justify-center">
              <div
                className={
                  def.id === "gallery_frame" || def.id === "photo_book" || def.id === "travel_journal"
                    ? "border bg-white p-1.5 shadow-sm"
                    : ""
                }
                style={{ borderColor: p.border }}
              >
                {avatarEl}
              </div>
            </div>
            <h3 className="text-base font-semibold">{doc.profile.display_name}</h3>
            {doc.profile.bio_text ? (
              <p className="mt-1 text-xs leading-relaxed" style={{ color: p.muted }}>
                {doc.profile.bio_text}
              </p>
            ) : null}
          </div>
        )}

        {def.id === "works_index" ? (
          <div
            className="grid grid-cols-[34px_minmax(0,1fr)_40px] gap-2 border border-b-0 px-2 py-1 text-[10px] font-semibold"
            style={{ background: p.surfaceAlt, borderColor: p.border, color: p.muted }}
          >
            <span>序号</span>
            <span>条目名称</span>
            <span className="text-right">类型</span>
          </div>
        ) : null}

        <div
          className={`${isTwoCol ? "grid grid-cols-2 gap-2" : "flex flex-col gap-2"} ${
            def.id === "event_schedule" ? "border-l-2 pl-3" : ""
          }`}
          style={{
            borderColor: def.id === "event_schedule" ? p.border : undefined,
          }}
        >
          {visibleBlocks.map((b, idx) => {
            const full = isFullRow(b) || autoFull[idx];
            const spanClass = full ? "col-span-full" : "";

            if (b.type === "heading") {
              return (
                <h4
                  key={b.id}
                  className="col-span-full pt-1.5 text-xs font-semibold"
                  style={{
                    color: def.id === "neo_brutal" ? "#fde047" : p.muted,
                    background: def.id === "neo_brutal" ? "#111111" : undefined,
                    padding: def.id === "neo_brutal" ? "3px 8px" : undefined,
                    borderBottom:
                      def.id === "resume_sheet" || def.id === "editorial_serif"
                        ? `1px solid ${p.ink}`
                        : undefined,
                  }}
                >
                  {b.data.text}
                </h4>
              );
            }
            if (b.type === "divider") {
              return (
                <div
                  key={b.id}
                  className={`col-span-full pt-1.5 text-center text-[11px] ${
                    def.id === "travel_journal" || def.id === "paper_note"
                      ? "border-t border-dashed"
                      : "border-t"
                  }`}
                  style={{ borderColor: p.border, color: p.muted }}
                >
                  {b.data.label ?? ""}
                </div>
              );
            }
            if (b.type === "social_bar") {
              return (
                <div key={b.id} className="col-span-full flex flex-wrap justify-center gap-1.5 py-1 text-xs">
                  {b.data.links.map((sl, i) => (
                    <span
                      key={i}
                      className="rounded-full border px-2.5 py-0.5 text-[11px]"
                      style={{ background: p.surface, borderColor: p.border, color: p.ink }}
                    >
                      {sl.label}
                    </span>
                  ))}
                </div>
              );
            }

            cardOrdinal += 1;
            const num = String(cardOrdinal).padStart(def.id === "works_index" ? 3 : 2, "0");
            const isPinned = def.id === "club_notice" && cardOrdinal === 1;
            const cardStyle = {
              background: isPinned
                ? "#fffbeb"
                : doc.theme.button_style === "outline"
                  ? "transparent"
                  : p.surface,
              color: p.ink,
              borderColor: isPinned
                ? "#d97706"
                : doc.theme.button_style === "outline"
                  ? p.ink
                  : p.border,
              borderWidth: def.id === "neo_brutal" ? "2px" : "1px",
              borderRadius: btnRadius,
              borderLeftWidth: isPinned ? "4px" : def.id === "reading_list" ? "3px" : undefined,
              borderLeftColor: isPinned ? "#d97706" : def.id === "reading_list" ? safeAccent : undefined,
              boxShadow:
                def.id === "neo_brutal"
                  ? "3px 3px 0 #111111"
                  : doc.theme.button_style === "shadow"
                    ? "0 4px 12px rgba(15,23,42,0.12)"
                    : undefined,
            };

            if (b.type === "link") {
              return (
                <div
                  key={b.id}
                  className={`flex items-center justify-between gap-2 border px-3 py-2.5 text-xs font-medium ${spanClass}`}
                  style={cardStyle}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {def.id === "podcast_show" ||
                    def.id === "reading_list" ||
                    def.id === "music_album" ||
                    def.id === "works_index" ||
                    def.id === "event_schedule" ? (
                      <span className="lk-mono shrink-0 text-[10px]" style={{ color: safeAccent }}>
                        {num}
                      </span>
                    ) : null}
                    {isPinned ? (
                      <span className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-bold text-amber-800">
                        置顶
                      </span>
                    ) : null}
                    <span className="truncate">{b.data.label || "未命名链接"}</span>
                  </span>
                  <span className="shrink-0 text-[10px]" style={{ color: p.muted }}>
                    {def.id === "works_index" || def.id === "music_album" ? (
                      "LINK"
                    ) : def.id === "product_catalog" ? (
                      "详情"
                    ) : (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M15 3h6v6" />
                        <path d="M10 14 21 3" />
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                      </svg>
                    )}
                  </span>
                </div>
              );
            }

            if (b.type === "file_card") {
              return (
                <div
                  key={b.id}
                  className={`flex items-center justify-between gap-2 border px-3 py-2 text-xs ${spanClass}`}
                  style={cardStyle}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Icon name="file" size="inline" />
                    <span className="truncate">{b.data.label || "共享文件"}</span>
                  </span>
                  <span className="shrink-0 text-[10px]" style={{ color: p.muted }}>
                    文件
                  </span>
                </div>
              );
            }

            return (
              <div
                key={b.id}
                className={`border p-2.5 text-center text-xs ${spanClass}`}
                style={cardStyle}
              >
                <div className="font-medium">
                  前往 {b.data.provider === "vimeo" ? "Vimeo" : "YouTube"} 安全观看
                </div>
                <div className="mt-0.5 text-[10px]" style={{ color: p.muted }}>
                  不自动加载第三方播放器
                </div>
              </div>
            );
          })}
        </div>

        {!doc.theme.hide_platform_branding ? (
          <footer
            className="mt-5 border-t pt-3 text-center text-[11px]"
            style={{ borderColor: p.border, color: p.muted }}
          >
            由 Linketic 强力驱动 · 举报异常主页
          </footer>
        ) : (
          <footer
            className="mt-5 border-t pt-3 text-center text-[11px]"
            style={{ borderColor: p.border, color: p.muted }}
          >
            举报异常主页
          </footer>
        )}
      </div>
    </div>
  );
}
