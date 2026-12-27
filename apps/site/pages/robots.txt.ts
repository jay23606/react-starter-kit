import type { APIRoute } from "astro";

// Generated, so that the sitemap's absolute address follows `site` in
// `astro.config.mjs`.
export const GET: APIRoute = ({ site }) =>
  new Response(`# Allow crawling of all content
User-agent: *
Disallow:

Sitemap: ${new URL("/sitemap-index.xml", site)}
`);
