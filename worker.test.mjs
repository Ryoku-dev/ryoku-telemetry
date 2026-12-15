import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "./worker.mjs";

const url = "https://ryoku.dev/api/telemetry";
const ip = "192.0.2.20";
const sample = { item: "subshells/python", event: "a".repeat(32) };
const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  const allow = { limit: () => ({ success: true }) };
  // Exercise the real SQLite statements with the D1 batch transaction contract.
  const env = {
    EDGE_LIMIT: allow, REPORT_LIMIT: allow, ITEM_LIMIT: allow,
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        let args = [];
        return {
          bind(...values) {
            args = values.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v);
            return this;
          },
          run: () => stmt.run(...args),
          first: () => stmt.get(...args),
          all: () => ({ results: stmt.all(...args) }),
        };
      },
      batch(queries) {
        db.exec("BEGIN");
        try {
          queries.forEach(q => q.run());
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const post = (report, headers) => worker.fetch(new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...headers },
    body: typeof report === "string" ? report : JSON.stringify(report),
  }), env);
  return { env, db, post, get: () => worker.fetch(new Request(url), env) };
}

test("one-way event digests deduplicate retries, independent of the item", async t => {
  const { db, post, get } = fixture(t);
  const retries = await Promise.all(Array.from({ length: 6 }, () => post(sample)));
  assert.ok(retries.every(r => r.status === 204));
  assert.equal((await post({ ...sample, item: "subshells/iris" })).status, 204);
  assert.equal(db.prepare("SELECT SUM(total) AS n FROM totals").get().n, 1);
  const row = db.prepare("SELECT * FROM seen").get();
  assert.deepEqual(Object.keys(row), ["digest", "day"]);
  assert.equal(row.digest.length, 32);
  assert.notEqual(Buffer.from(row.digest).toString(), sample.event);
  assert.deepEqual(await (await get()).json(), {});
});

test("GET suppresses small totals and exposes only completed groups of five", async t => {
  const { post, get } = fixture(t);
  for (let i = 1; i <= 10; i++) {
    assert.equal((await post({ ...sample, event: i.toString(16).padStart(32, "0") })).status, 204);
    const r = await get();
    assert.equal(r.headers.get("cache-control"), "public, max-age=300");
    assert.deepEqual(await r.json(), i < 5 ? {} : { [sample.item]: i - i % 5 });
  }
});

test("an interrupted increment cannot consume a retry code", async t => {
  const { db, post } = fixture(t);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON totals BEGIN SELECT RAISE(ABORT, 'offline'); END;");
  const r = await post(sample);
  assert.equal(r.status, 503);
  assert.equal(await r.text(), "");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seen").get().n, 0);
  db.exec("DROP TRIGGER fail");
  assert.equal((await post(sample)).status, 204);
  assert.equal(db.prepare("SELECT total FROM totals").get().total, 1);
});

test("invalid routes, browser writes, extra fields and oversized bodies cannot count", async t => {
  const { env, db, post } = fixture(t);
  for (const path of [url + "/", url + "?item=1", "https://example.com/api/telemetry"]) {
    assert.equal((await worker.fetch(new Request(path), env)).status, 404);
  }
  for (const method of ["PUT", "DELETE", "OPTIONS", "HEAD"]) {
    assert.equal((await worker.fetch(new Request(url, { method }), env)).status, 405);
  }
  for (const key of ["Origin", "Cookie", "Authorization", "Referer", "Sec-Fetch-Site", "Content-Encoding"]) {
    assert.equal((await post(sample, { [key]: "x" })).status, 403);
  }
  assert.equal((await post(sample, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(sample, { "content-length": "257" })).status, 413);
  for (const input of ["null", [], "invalid", " ".repeat(257) + JSON.stringify(sample),
    '{"item":"extra",' + JSON.stringify(sample).slice(1), { ...sample, user: "test" },
    { item: sample.item }, { ...sample, event: sample.event.toUpperCase() },
    { ...sample, event: [sample.event] }, { ...sample, item: "subshells/../python" },
    { ...sample, item: "subshells/" + "a".repeat(129) }, { ...sample, item: "private/iris" },
    { ...sample, item: "fastfetch/unknown" }, { ...sample, item: "subshells/a--b" }]) {
    assert.equal((await post(input)).status, 400);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seen").get().n, 0);
});

test("rate limits use temporary buckets and repeated retries do not add installs", async t => {
  const { env, db, post } = fixture(t);
  const keys = [];
  const deny = { limit: ({ key }) => { keys.push(key); return { success: false }; } };
  for (const name of ["EDGE_LIMIT", "REPORT_LIMIT", "ITEM_LIMIT"]) {
    const prev = env[name];
    env[name] = deny;
    assert.equal((await post(sample)).status, 429);
    env[name] = prev;
  }
  await post(sample);
  env.ITEM_LIMIT = deny;
  assert.equal((await post(sample)).status, 204);
  assert.equal((await post({ ...sample, event: "0".repeat(32) })).status, 429);
  assert.ok(keys.every(key => !key.includes(ip) && !key.includes(sample.event)));
  assert.equal(db.prepare("SELECT total FROM totals").get().total, 1);
});

test("only cron updates both official branches, preserves good data and expires old digests", async t => {
  const { env, db, post } = fixture(t);
  const mocks = t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(init.redirect, "manual");
    const [, branch, category] = path.match(/^https:\/\/raw\.githubusercontent\.com\/Ryoku-dev\/ryostore\/(main|unstable-dev)\/(subshells|rices)\/registry\.json$/);
    return Response.json({ schema: 1, [category]: [{ id: branch }] });
  });
  for (const item of ["subshells/iris", "lockscreens/clockwork-tape", "fastfetch/ryoku-dossier"]) {
    assert.equal((await post({ ...sample, item })).status, 204);
  }
  assert.equal((await post({ ...sample, item: "subshells/new" })).status, 503);
  assert.equal(mocks.mock.callCount(), 0);
  db.exec("INSERT INTO seen VALUES (randomblob(32),unixepoch()/86400-8),(randomblob(32),unixepoch()/86400-7)");
  await worker.scheduled({}, env);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seen").get().n, 2);
  for (const item of ["subshells/main", "rices/main", "subshells/unstable-dev", "rices/unstable-dev"]) {
    assert.equal((await post({ ...sample, item })).status, 204);
  }
  assert.equal((await post({ ...sample, item: "rices/not-in-catalogue" })).status, 400);
  assert.equal(mocks.mock.callCount(), 4);
  mocks.mock.mockImplementation(async () => Response.json({ schema: 1, subshells: [{}] }));
  await worker.scheduled({}, env);
  assert.equal((await post({ ...sample, item: "subshells/unstable-dev" })).status, 204);
  assert.equal((await post({ ...sample, item: "subshells/undefined" })).status, 400);
});

test("allowlisted products and reviewed failure types never accept raw diagnostics", async t => {
  const { db, post, get } = fixture(t);
  for (const [i, item] of ["apps/ryoni", "desktop/ryoku", "tools/prowl-engine", "failures/ryoni/segfault"].entries()) {
    for (let n=1; n<=5; n++) {
      assert.equal((await post({item, event:(10*i+n).toString(16).padStart(32, "0")})).status, 204);
    }
    assert.equal((await (await get()).json())[item], 5);
  }
  for (const item of ["apps/arbitrary", "desktop/hostname", "tools/private", "failures/unknown/crash",
      "failures/ryoni/path", "failures/ryoni/crash/irrelevant", "failures/ryoni/segfault\n"]) {
    assert.equal((await post({...sample, item})).status, 400);
  }
  for (const name of ["log", "ip", "user", "path", "message", "hostname", "version", "email", "stack"]) {
    assert.equal((await post({...sample, item:"failures/ryoku/crash", [name]:"private"})).status, 400);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seen").get().n, 20);
});
