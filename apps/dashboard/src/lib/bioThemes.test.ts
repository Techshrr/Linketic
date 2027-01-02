import assert from "node:assert/strict";
import test from "node:test";
import type * as BioThemesModule from "./bioThemes";

const mod = (await import(
  new URL("./bioThemes.ts", import.meta.url).href
)) as typeof BioThemesModule;

const {
  BIO_THEME_REGISTRY,
  applyBioThemePreset,
  contrastRatio,
  ensureReadableAccent,
  groupBioThemes,
  isPremiumBioThemeUnlocked,
  pickContrastTextColor,
} = mod;

test("包含全部 21 套主题且分组严格为 2 + 6 + 13", () => {
  assert.equal(BIO_THEME_REGISTRY.length, 21);
  const groups = groupBioThemes();
  assert.equal(groups.length, 3);
  assert.equal(groups.find((g) => g.id === "classic")?.themes.length, 2);
  assert.equal(groups.find((g) => g.id === "featured")?.themes.length, 6);
  assert.equal(groups.find((g) => g.id === "scene")?.themes.length, 13);

  const ids = new Set(BIO_THEME_REGISTRY.map((t) => t.id));
  assert.equal(ids.size, 21);
  const freeIds = BIO_THEME_REGISTRY.filter((t) => t.free).map((t) => t.id);
  assert.deepEqual(freeIds, ["minimal_light", "carbon_dark"]);
});

test("切换全部 21 套主题深拷贝保留 6 类块及全部可选字段零丢失", () => {
  const origin = {
    schema_version: 1 as const,
    profile: {
      display_name: "林致远",
      bio_text: "多主题零丢失验证",
      avatar_url: "https://cdn.example.org/a.png",
    },
    theme: {
      preset_id: "minimal_light" as const,
      layout: "bento" as const,
      brand_color: "#1649c6",
      button_style: "outline" as const,
      hide_platform_branding: false,
    },
    seo: {
      title: "SEO 标题",
      description: "SEO 描述",
      og_image_url: "https://cdn.example.org/og.png",
      no_index: false,
    },
    blocks: [
      { id: "1", type: "heading", visible: true, grid_span: 2, data: { text: "精选" } },
      {
        id: "2",
        type: "link",
        visible: true,
        start_at: "2026-01-01T00:00:00Z",
        end_at: "2028-01-01T00:00:00Z",
        grid_span: 1,
        data: { label: "官网", url: "https://example.org", icon: "globe" },
      },
      { id: "3", type: "divider", visible: false, data: { label: "分隔" } },
      {
        id: "4",
        type: "social_bar",
        visible: true,
        data: { links: [{ label: "GitHub", network: "github", url: "https://github.com/linketic" }] },
      },
      {
        id: "5",
        type: "file_card",
        visible: true,
        data: { resource_id: "01950000-0000-7000-8000-000000000099", label: "手册" },
      },
      { id: "6", type: "embed_media", visible: true, data: { provider: "vimeo", video_id: "123456789" } },
    ],
  };

  let cur: typeof origin = origin;
  for (const theme of BIO_THEME_REGISTRY) {
    const next = applyBioThemePreset(cur, theme.id);
    assert.equal(next.theme.preset_id, theme.id);
    assert.deepEqual(next.blocks, origin.blocks);
    assert.deepEqual(next.profile, origin.profile);
    assert.deepEqual(next.seo, origin.seo);
    assert.notEqual(next.blocks, cur.blocks, "切换主题必须返回深拷贝数组引用");
    cur = next as unknown as typeof origin;
  }
});

test("套餐解锁与极端品牌色对比度守卫", () => {
  assert.equal(isPremiumBioThemeUnlocked("free"), false);
  assert.equal(isPremiumBioThemeUnlocked(undefined), false);
  assert.equal(isPremiumBioThemeUnlocked("lite"), true);
  assert.equal(isPremiumBioThemeUnlocked("pro"), true);
  assert.equal(isPremiumBioThemeUnlocked("team"), true);
  assert.equal(isPremiumBioThemeUnlocked("business"), true);
  assert.equal(isPremiumBioThemeUnlocked("enterprise"), true);

  for (const bg of ["#ffffff", "#000000", "#fde047", "#1649c6"]) {
    const fg = pickContrastTextColor(bg);
    assert.ok(contrastRatio(fg, bg) >= 4.5, `bg=${bg} fg=${fg} 对比度不足`);
  }
  assert.equal(ensureReadableAccent("#ffffff", "#ffffff", "#2563eb"), "#2563eb");
  assert.equal(ensureReadableAccent("#000000", "#08090a", "#6ee7b7"), "#6ee7b7");
  assert.equal(ensureReadableAccent("#1d4ed8", "#ffffff", "#2563eb"), "#1d4ed8");
});
