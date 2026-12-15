import products from "./products.json" with { type: "json" };

const endpoint = "https://ryoku.dev/api/telemetry";
const itemPattern = /^(subshells|rices|fastfetch|lockscreens|desktop|apps|tools)\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const maxBody = 256;
const bundled = new Set(Object.entries(products).flatMap(([group, ids]) => ids.map(id => group + "/" + id)));
const components = new Set([...products.desktop, ...products.apps, ...products.tools]);
const reasons = new Set(["crash", "out-of-memory", "hang", "failed-start", "segfault", "abort",
  "illegal-instruction", "bus-error", "arithmetic-error"]);

function reviewedFailure(key) {
  const fields = key.split("/");
  return fields.length === 3 && fields[0] === "failures" &&
    components.has(fields[1]) && reasons.has(fields[2]);
}

const empty = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const digest = value => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

// Only the timer talks to GitHub. Bad or missing registries leave the last good snapshot in place.
async function refresh(db, branch, category) {
  const source = branch + "/" + category;
  const response = await fetch("https://raw.githubusercontent.com/Ryoku-dev/ryostore/" + source + "/registry.json",
    { redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (!response.ok) return;
  const registry = await response.json();
  if (registry?.schema !== 1 || !Array.isArray(registry[category])) return;
  if (!registry[category].every(row => typeof row?.id === "string" &&
      row.id.length <= 128 && itemPattern.test(category + "/" + row.id))) return;
  const items = registry[category].map(row => category + "/" + row.id);
  await db.prepare("INSERT INTO catalogues(source, items) VALUES (?, ?) " +
    "ON CONFLICT(source) DO UPDATE SET items=excluded.items WHERE items<>excluded.items")
    .bind(source, JSON.stringify(items)).run();
}

async function readReport(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(maxBody);
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (length + value.length > maxBody) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const data = JSON.parse(text);
    if (typeof data?.item !== "string" || typeof data.event !== "string" ||
        Object.keys(data).length !== 2 || (!itemPattern.test(data.item) && !reviewedFailure(data.item)) ||
        data.item.split("/")[1].length > 128 || !/^[0-9a-f]{32}$/.test(data.event)) return null;
    // Neither valid field contains whitespace or escapes. Reject duplicate keys too.
    return text.replace(/[ \t\r\n]/g, "") === JSON.stringify(data) ? data : null;
  } catch {
    return null;
  }
}

async function record(request, env) {
  const h = request.headers;
  if (["origin", "referer", "cookie", "authorization", "content-encoding"].some(name => h.has(name)) ||
      [...h.keys()].some(name => name.startsWith("sec-fetch-"))) return empty(403);
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(h.get("content-type"))) return empty(415);
  const length = h.get("content-length");
  if (length !== null && (!/^\d{1,3}$/.test(length) || Number(length) > maxBody)) return empty(413);

  const ip = h.get("cf-connecting-ip");
  if (!ip) return empty(403);
  if (!(await env.EDGE_LIMIT.limit({ key: "writes" })).success) return empty(429);
  // Ephemeral per-minute bucket. Neither this key nor the network address goes to D1.
  const key = btoa(String.fromCharCode(...new Uint8Array(await digest(Math.floor(Date.now() / 60000) + ":" + ip))));
  if (!(await env.REPORT_LIMIT.limit({ key })).success) return empty(429);
  const report = await readReport(request);
  if (!report) return empty(400);
  const { item, event } = report;
  const db = env.DB;
  if (!bundled.has(item) && !reviewedFailure(item)) {
    const category = item.split("/")[0];
    if (category !== "subshells" && category !== "rices") return empty(400);
    const { results } = await db.prepare("SELECT items FROM catalogues WHERE source IN (?, ?)")
      .bind("main/" + category, "unstable-dev/" + category).all();
    if (!results.some(row => JSON.parse(row.items).includes(item))) return empty(results.length < 2 ? 503 : 400);
  }

  const hash = await digest(event);
  if (!(await env.ITEM_LIMIT.limit({ key: key + ":" + item })).success) {
    const duplicate = await db.prepare("SELECT 1 FROM seen WHERE digest=?").bind(hash).first();
    return empty(duplicate ? 204 : 429);
  }

  // D1 batches run in one transaction. SQLite changes() is 1 only on the first insertion.
  await db.batch([
    db.prepare("INSERT INTO seen(digest, day) VALUES (?, unixepoch()/86400) ON CONFLICT DO NOTHING").bind(hash),
    db.prepare("INSERT INTO totals(item, total) SELECT ?, 1 WHERE changes()=1 " +
      "ON CONFLICT(item) DO UPDATE SET total=total+1").bind(item),
  ]);
  return empty(204);
}

async function totals(db, ctx) {
  const cache = globalThis.caches?.default;
  const cached = await cache?.match(endpoint);
  if (cached) return cached;
  const { results } = await db.prepare("SELECT item, total - total % 5 AS count FROM totals WHERE total>=5").all();
  const response = Response.json(Object.fromEntries(results.map(row => [row.item, row.count])),
    { headers: { "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  if (cache) ctx.waitUntil(cache.put(endpoint, response.clone()).catch(() => {}));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    if (request.url !== endpoint) return empty(404);
    try {
      if (request.method === "GET") return await totals(env.DB, ctx);
      if (request.method === "POST") return await record(request, env);
      return empty(405);
    } catch {
      return empty(503);
    }
  },
  async scheduled(_event, env) {
    await env.DB.prepare("DELETE FROM seen WHERE day < unixepoch()/86400 - 7").run();
    await Promise.all(["main", "unstable-dev"].flatMap(branch =>
      ["subshells", "rices"].map(category => refresh(env.DB, branch, category))));
  },
};
