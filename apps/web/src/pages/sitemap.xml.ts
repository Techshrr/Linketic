import type { APIRoute } from "astro";
import { LEGAL_DOCS } from "../lib/legal";

interface SitemapEntry {
  path: string;
  changefreq: "daily" | "weekly" | "monthly";
  priority: string;
}

const PUBLIC_ENTRIES: readonly SitemapEntry[] = [
  { path: "/", changefreq: "weekly", priority: "1.0" },
  { path: "/products/links", changefreq: "weekly", priority: "0.9" },
  { path: "/products/files", changefreq: "weekly", priority: "0.9" },
  { path: "/products/text", changefreq: "weekly", priority: "0.9" },
  { path: "/products/bio", changefreq: "weekly", priority: "0.9" },
  { path: "/solutions/teams", changefreq: "weekly", priority: "0.8" },
  { path: "/solutions/developers", changefreq: "weekly", priority: "0.8" },
  { path: "/solutions/creators", changefreq: "weekly", priority: "0.8" },
  { path: "/pricing", changefreq: "weekly", priority: "0.9" },
  { path: "/developers", changefreq: "weekly", priority: "0.8" },
  { path: "/docs", changefreq: "weekly", priority: "0.8" },
  { path: "/help", changefreq: "weekly", priority: "0.8" },
  { path: "/changelog", changefreq: "weekly", priority: "0.7" },
  { path: "/status", changefreq: "daily", priority: "0.6" },
  { path: "/abuse", changefreq: "monthly", priority: "0.6" },
  { path: "/contact", changefreq: "monthly", priority: "0.6" },
  ...LEGAL_DOCS.map(
    (doc): SitemapEntry => ({
      path: `/legal/${doc.slug}`,
      changefreq: "monthly",
      priority: "0.4",
    }),
  ),
];

export const GET: APIRoute = ({ site }) => {
  const origin = (site?.toString() || "https://www.linketic.com").replace(/\/$/, "");
  const lastmod = new Date().toISOString().slice(0, 10);

  const urls = PUBLIC_ENTRIES.map(
    (entry) => `  <url>
    <loc>${origin}${entry.path}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`,
  ).join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
    },
  });
};
