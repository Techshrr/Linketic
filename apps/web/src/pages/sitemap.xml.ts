import type { APIRoute } from "astro";

const PUBLIC_PATHS = [
  "/",
  "/products/links",
  "/products/files",
  "/products/text",
  "/products/bio",
  "/solutions/teams",
  "/solutions/developers",
  "/solutions/creators",
  "/pricing",
  "/developers",
  "/docs",
  "/help",
  "/abuse",
  "/status",
  "/changelog",
  "/contact",
] as const;

export const GET: APIRoute = ({ site }) => {
  const origin = (site?.toString() || "http://127.0.0.1:4321").replace(/\/$/, "");
  const urls = PUBLIC_PATHS.map(
    (p) => `  <url><loc>${origin}${p}</loc></url>`,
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
