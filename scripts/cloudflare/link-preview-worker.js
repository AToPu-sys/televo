// Cloudflare Worker for gettelevo.space/u/* and /join/*: serves the landing page
// (link.html) with a preview card of the person or group the link points to.
// If anything goes wrong the plain page is served, so a link never breaks.
const STRINGS = {
  en: {
    person: (n) => [`${n} on Televo`, `Message ${n} on Televo, a free messenger without ads.`],
    group: (n, c) => [`Join ${n} on Televo`, `${c} members. Open the link to join the group on Televo.`],
  },
  ru: {
    person: (n) => [`${n} в Televo`, `Напишите ${n} в Televo, бесплатном мессенджере без рекламы.`],
    group: (n, c) => [`Вступайте в «${n}» в Televo`, `Участников: ${c}. Откройте ссылку, чтобы вступить в группу в Televo.`],
  },
};

async function lookup(env, kind, key) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/public_link_preview`, {
    method: "POST",
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ secret: env.PREVIEW_SECRET, p_kind: kind, p_key: key }),
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) return null;
  const rows = await response.json();
  return rows[0] ?? null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/(u|join)\/([A-Za-z0-9_.-]{1,64})\/?$/);
    if (!match || request.method !== "GET") return fetch(request);
    const page = await fetch(new URL("/link", url).toString(), { headers: { "User-Agent": "televo-link-preview" } });
    const out = new Response(page.body, { status: 200, headers: page.headers });
    out.headers.set("Cache-Control", "public, max-age=300");
    out.headers.set("Content-Type", "text/html; charset=utf-8");
    let row = null;
    try {
      row = await lookup(env, match[1], match[2]);
    } catch (_) {}
    if (!row) return out;

    const lang = (request.headers.get("Accept-Language") || "").toLowerCase().startsWith("ru") ? "ru" : "en";
    const [title, description] =
      match[1] === "u" ? STRINGS[lang].person(row.title) : STRINGS[lang].group(row.title, row.subtitle);
    const image = row.image || null;
    const set = (attr, value) => ({ element: (e) => e.setAttribute("content", value) });
    const rewriter = new HTMLRewriter()
      .on("title", { element: (e) => e.setInnerContent(title) })
      .on('meta[property="og:title"]', set("content", title))
      .on('meta[property="og:description"]', set("content", description))
      .on('meta[name="twitter:card"]', set("content", image ? "summary" : "summary_large_image"));
    if (image) {
      rewriter
        .on('meta[property="og:image"]', set("content", image))
        .on('meta[property="og:image:width"]', { element: (e) => e.remove() })
        .on('meta[property="og:image:height"]', { element: (e) => e.remove() });
    }
    return rewriter.transform(out);
  },
};
