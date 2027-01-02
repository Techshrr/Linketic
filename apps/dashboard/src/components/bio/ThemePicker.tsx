import {
  groupBioThemes,
  type BioThemeDefinition,
  type BioThemeId,
} from "../../lib/bioThemes";

function ThemeThumbnail({ theme }: { theme: BioThemeDefinition }) {
  const p = theme.palette;
  const lineBg = theme.isDark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.16)";
  const mutedBg = theme.isDark ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.1)";

  switch (theme.id) {
    case "bento_grid":
    case "product_catalog":
    case "gallery_frame":
    case "photo_book":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{ background: p.bg, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="flex items-center gap-1.5">
            <span className="h-3 w-3 shrink-0 rounded" style={{ background: p.accent }} />
            <span className="h-1.5 flex-1 rounded-sm" style={{ background: lineBg }} />
          </div>
          <div className="grid grid-cols-2 gap-1">
            <div className="h-4 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-4 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="col-span-2 h-2.5 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
          </div>
        </div>
      );
    case "music_album":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{ background: p.bg, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="flex items-center gap-1">
            <div className="relative flex items-center">
              <span className="relative z-10 h-5 w-5 rounded-[2px]" style={{ background: p.accent }} />
              <span className="-ml-2.5 h-5 w-5 rounded-full border" style={{ background: "#27272a", borderColor: "rgba(255,255,255,0.22)" }} />
            </div>
            <div className="flex-1 space-y-1">
              <div className="h-1.5 w-3/4 rounded-sm" style={{ background: lineBg }} />
              <div className="h-1 w-1/2 rounded-sm" style={{ background: mutedBg }} />
            </div>
          </div>
          <div className="space-y-1 border-t pt-1" style={{ borderColor: p.border }}>
            <div className="h-1.5 w-full rounded-sm" style={{ background: mutedBg }} />
            <div className="h-1.5 w-4/5 rounded-sm" style={{ background: mutedBg }} />
          </div>
        </div>
      );
    case "event_schedule":
      return (
        <div
          className="flex h-16 w-full gap-1.5 rounded-md border p-1.5"
          style={{ background: p.bg, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="flex flex-col items-center justify-around py-1">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: p.accent }} />
            <span className="h-2.5 w-px" style={{ background: p.border }} />
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: p.accent }} />
            <span className="h-2.5 w-px" style={{ background: p.border }} />
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: p.accent }} />
          </div>
          <div className="flex flex-1 flex-col justify-between gap-1">
            <div className="h-3 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-3 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-3 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
          </div>
        </div>
      );
    case "club_notice":
      return (
        <div
          className="flex h-16 w-full flex-col overflow-hidden rounded-md border"
          style={{ background: p.surface, borderColor: p.accent }}
          aria-hidden="true"
        >
          <div
            className="h-2 w-full"
            style={{
              background: "repeating-linear-gradient(-45deg, #1e3a8a 0, #1e3a8a 5px, #f59e0b 5px, #f59e0b 10px)",
            }}
          />
          <div className="flex flex-1 flex-col justify-between p-1.5">
            <div className="flex items-center gap-1 rounded-sm border px-1" style={{ background: "#fffbeb", borderColor: "#d97706", height: "12px" }}>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: "#d97706" }} />
              <span className="h-1 flex-1 rounded-sm" style={{ background: "rgba(146,64,14,0.35)" }} />
            </div>
            <div className="h-2.5 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-2.5 rounded-sm border" style={{ background: p.surface, borderColor: p.border }} />
          </div>
        </div>
      );
    case "neo_brutal":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-[4px] border-2 p-1.5"
          style={{ background: p.bg, borderColor: "#111111" }}
          aria-hidden="true"
        >
          <div className="h-4 rounded-[2px] border-[1.5px]" style={{ background: "#fde047", borderColor: "#111111", boxShadow: "1.5px 1.5px 0 #111111" }} />
          <div className="h-3 rounded-[2px] border-[1.5px]" style={{ background: "#ffffff", borderColor: "#111111", boxShadow: "1.5px 1.5px 0 #111111" }} />
          <div className="h-3 rounded-[2px] border-[1.5px]" style={{ background: "#ffffff", borderColor: "#111111", boxShadow: "1.5px 1.5px 0 #111111" }} />
        </div>
      );
    case "works_index":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-[2px] border p-1.5"
          style={{ background: p.surface, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="h-2 w-full" style={{ background: p.surfaceAlt }} />
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-1 border-b pb-0.5" style={{ borderColor: p.border }}>
              <span className="h-1.5 w-3 rounded-[1px]" style={{ background: mutedBg }} />
              <span className="h-1.5 flex-1 rounded-[1px]" style={{ background: lineBg }} />
              <span className="h-1.5 w-3 rounded-[1px]" style={{ background: mutedBg }} />
            </div>
          ))}
        </div>
      );
    case "paper_note":
    case "editorial_serif":
    case "reading_list":
    case "resume_sheet":
    case "travel_journal":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-[3px] border p-1.5"
          style={{
            background: p.surface,
            borderColor: p.border,
            borderLeftWidth: theme.id === "reading_list" ? "3px" : "1px",
            borderLeftColor: theme.id === "reading_list" ? p.accent : p.border,
          }}
          aria-hidden="true"
        >
          <div className="flex items-center justify-between border-b pb-1" style={{ borderColor: p.border }}>
            <span className="h-2 w-10 rounded-[1px]" style={{ background: lineBg }} />
            <span className="h-2.5 w-4 rounded-[1px] border border-dashed" style={{ borderColor: p.accent }} />
          </div>
          <div className="space-y-1">
            <div className="h-1.5 w-full border-b border-dashed" style={{ borderColor: p.border }} />
            <div className="h-1.5 w-5/6 border-b border-dashed" style={{ borderColor: p.border }} />
            <div className="h-1.5 w-2/3 border-b border-dashed" style={{ borderColor: p.border }} />
          </div>
        </div>
      );
    case "podcast_show":
    case "business_card":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{ background: p.bg, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="flex items-center gap-1.5 rounded border p-1" style={{ background: p.surface, borderColor: p.border }}>
            <span className="h-4 w-4 shrink-0 rounded" style={{ background: p.accent }} />
            <div className="flex-1 space-y-1">
              <div className="h-1.5 w-3/4 rounded-sm" style={{ background: lineBg }} />
              <div className="h-1 w-1/2 rounded-sm" style={{ background: mutedBg }} />
            </div>
          </div>
          <div className="space-y-1">
            <div className="h-2 rounded-sm" style={{ background: p.surfaceAlt }} />
            <div className="h-2 rounded-sm" style={{ background: p.surface }} />
          </div>
        </div>
      );
    case "sunset_mesh":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{
            background: "linear-gradient(135deg,#ffedd5 0%,#fecaca 55%,#fef3c7 100%)",
            borderColor: p.border,
          }}
          aria-hidden="true"
        >
          <div className="mx-auto h-3.5 w-3.5 rounded-full" style={{ background: p.accent }} />
          <div className="space-y-1">
            <div className="h-2.5 rounded" style={{ background: "rgba(255,251,247,0.9)" }} />
            <div className="h-2.5 rounded" style={{ background: "rgba(255,251,247,0.9)" }} />
          </div>
        </div>
      );
    case "emerald_glow":
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{
            background: "radial-gradient(ellipse at 50% 0%, rgba(16,185,129,0.42), #06110e 70%)",
            borderColor: p.border,
          }}
          aria-hidden="true"
        >
          <div className="mx-auto h-4 w-4 rounded-full border" style={{ background: p.accent, borderColor: "#6ee7b7" }} />
          <div className="space-y-1">
            <div className="h-2.5 rounded border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-2.5 rounded border" style={{ background: p.surface, borderColor: p.border }} />
          </div>
        </div>
      );
    default:
      return (
        <div
          className="flex h-16 w-full flex-col justify-between rounded-md border p-1.5"
          style={{ background: p.bg, borderColor: p.border }}
          aria-hidden="true"
        >
          <div className="mx-auto h-3.5 w-3.5 rounded-full" style={{ background: p.accent }} />
          <div className="space-y-1">
            <div className="h-2.5 rounded border" style={{ background: p.surface, borderColor: p.border }} />
            <div className="h-2.5 rounded border" style={{ background: p.surface, borderColor: p.border }} />
          </div>
        </div>
      );
  }
}

export function ThemePicker({
  selectedId,
  unlocked,
  disabled,
  onSelect,
  onLockedClick,
}: {
  selectedId: BioThemeId;
  unlocked: boolean;
  disabled?: boolean;
  onSelect: (theme: BioThemeDefinition) => void;
  onLockedClick: (theme: BioThemeDefinition) => void;
}) {
  const groups = groupBioThemes();

  return (
    <div className="space-y-4" role="radiogroup" aria-label="个人主页主题预设（共 21 套）">
      {groups.map((group) => (
        <div key={group.id} className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h3 className="text-xs font-semibold text-[var(--fg)]">
                {group.label}（{group.themes.length}）
              </h3>
              <span className="text-xs text-[var(--muted)]">{group.subtitle}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {group.themes.map((theme) => {
              const isSelected = theme.id === selectedId;
              const isLocked = !theme.free && !unlocked;
              return (
                <button
                  key={theme.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={disabled}
                  title={theme.description}
                  data-theme-id={theme.id}
                  onClick={() => {
                    if (isLocked) {
                      onLockedClick(theme);
                      return;
                    }
                    onSelect(theme);
                  }}
                  className={`group flex flex-col gap-1.5 rounded-lg border p-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand)] disabled:cursor-not-allowed disabled:opacity-55 ${
                    isSelected
                      ? "border-[var(--brand)] bg-[var(--brand-soft)]/35 ring-1 ring-[var(--brand)]"
                      : "border-[var(--line)] bg-[var(--surface)] hover:border-[var(--line-strong)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <ThemeThumbnail theme={theme} />
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate text-xs font-medium text-[var(--fg)]">
                      {theme.label}
                    </span>
                    {isSelected ? (
                      <span className="shrink-0 rounded bg-[var(--brand)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white">
                        当前
                      </span>
                    ) : isLocked ? (
                      <span className="shrink-0 rounded border border-[var(--line-strong)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--muted)]">
                        Lite+
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
