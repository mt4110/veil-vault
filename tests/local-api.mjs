// Exercise the actual Wasm Worker and a disposable local D1 database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_PUBLISH_TOKEN = "a".repeat(64);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function httpRequest(port, method, path, { body = null, contentType = "text/plain; charset=utf-8", chunked = false, authorization = `Bearer ${TEST_PUBLISH_TOKEN}` } = {}) {
  return new Promise((resolvePromise, reject) => {
    const headers = {};
    if (body !== null) headers["Content-Type"] = contentType;
    if (method === "POST" && authorization !== null) headers["Authorization"] = authorization;
    if (chunked) {
      headers["Transfer-Encoding"] = "chunked";
    } else if (body !== null) {
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = http.request({ hostname: "127.0.0.1", port, method, path, headers, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const lowerHeaders = Object.fromEntries(
          Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : v])
        );
        resolvePromise({ status: res.statusCode, headers: lowerHeaders, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    if (body !== null) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (chunked) {
        req.write(buf.subarray(0, 32768));
        req.write(buf.subarray(32768));
      } else {
        req.write(buf);
      }
    }
    req.end();
  });
}

export async function runLocalApiChecks(stateDir, port) {
  const state = resolve(stateDir);
  assert.ok(statSync(state).isDirectory(), "--persist-to must be an existing directory");
  let checks = 0;

  const sql = (query) => {
    const out = execFileSync(
      "npx",
      ["--no-install", "wrangler", "d1", "execute", "veil-vault", "--local", "--persist-to", state, "--command", query, "--json"],
      { cwd: ROOT, encoding: "utf8", timeout: 30000 }
    );
    return JSON.parse(out)[0].results;
  };

  const expect = (res, expectedStatus) => {
    assert.equal(res.status, expectedStatus, `expected ${expectedStatus}, got ${res.status}: ${res.body.toString()}`);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    checks += 1;
    return res.body;
  };

  const create = async (payload = Buffer.from("dummy-ciphertext")) => {
    const body = expect(await httpRequest(port, "POST", "/api/secrets", { body: payload }), 201);
    const rec = JSON.parse(body.toString("utf8"));
    assert.match(rec.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(rec.expires_in_seconds, 86400);
    return rec.id;
  };

  assert.equal(sql("SELECT count(*) AS n FROM secrets")[0].n, 0, "Use a fresh test DB");

  for (const auth of [
    null,
    `Basic ${TEST_PUBLISH_TOKEN}`,
    `Bearer ${"b".repeat(64)}`,
    `Bearer ${"a".repeat(63)}`,
    `Bearer  ${TEST_PUBLISH_TOKEN}`,
    `Bearer ${TEST_PUBLISH_TOKEN} extra`,
  ]) {
    const res = await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from("must-not-be-stored"), authorization: auth });
    assert.deepEqual(JSON.parse(expect(res, 401).toString("utf8")), { error: "unauthorized" });
    assert.equal(res.headers["www-authenticate"], "Bearer");
  }
  assert.equal(sql("SELECT count(*) AS n FROM secrets")[0].n, 0);
  console.log("PASS: missing/wrong publisher credentials cannot write to D1");

  const payload = Buffer.from("dummy-日本語-ciphertext", "utf8");
  let secretId = await create(payload);
  let path = `/api/secrets/${secretId}`;
  expect(await httpRequest(port, "HEAD", path), 405);
  expect(await httpRequest(port, "OPTIONS", path), 405);
  assert.deepEqual(expect(await httpRequest(port, "GET", path), 200), payload);
  expect(await httpRequest(port, "GET", path), 404);
  assert.equal(sql(`SELECT count(*) AS n FROM secrets WHERE id = '${secretId}'`)[0].n, 0);

  secretId = await create();
  path = `/api/secrets/${secretId}`;
  const results = await Promise.all(Array.from({ length: 24 }, () => httpRequest(port, "GET", path)));
  const statuses = results.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, 1, `statuses: ${statuses}`);
  assert.equal(statuses.filter((s) => s === 404).length, 23, `statuses: ${statuses}`);
  for (const r of results) {
    const body = expect(r, r.status);
    if (r.status === 200) assert.equal(body.toString("utf8"), "dummy-ciphertext");
  }
  console.log("PASS: 24 concurrent GETs -> one 200 and 23 404s");

  let expiredId = await create();
  sql(`UPDATE secrets SET created_at = unixepoch() - 86400 WHERE id = '${expiredId}'`);
  expect(await httpRequest(port, "GET", `/api/secrets/${expiredId}`), 404);
  assert.equal(sql(`SELECT count(*) AS n FROM secrets WHERE id = '${expiredId}'`)[0].n, 0);

  expiredId = await create();
  const activeId = await create();
  sql(`UPDATE secrets SET created_at = unixepoch() - 86401 WHERE id = '${expiredId}'`);
  const sched = await httpRequest(port, "GET", "/__scheduled?cron=0+*+*+*+*");
  assert.equal(sched.status, 200);
  const ids = new Set(sql("SELECT id FROM secrets").map((r) => r.id));
  assert.ok(!ids.has(expiredId) && ids.has(activeId));
  expect(await httpRequest(port, "GET", `/api/secrets/${activeId}`), 200);
  console.log("PASS: expiry boundary and Cron cleanup preserve active records");

  expect(await httpRequest(port, "GET", "/api/secrets/not-a-uuid"), 400);
  expect(await httpRequest(port, "GET", `/api/secrets/${randomUUID()}`), 404);
  expect(await httpRequest(port, "GET", "/api/secrets/00000000-0000-0000-0000-000000000000"), 400);
  expect(await httpRequest(port, "GET", "/api/secrets/aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa"), 400);
  expect(await httpRequest(port, "GET", "/api/secrets"), 405);
  expect(await httpRequest(port, "GET", "/missing"), 404);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from("{}"), contentType: "application/json" }), 415);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.alloc(0) }), 400);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from(" \n\t") }), 400);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from([0xff]) }), 400);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.alloc(65537, 0x78) }), 413);
  expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.alloc(65537, 0x78), chunked: true }), 413);
  const boundaryId = await create(Buffer.alloc(65536, 0x78));
  assert.deepEqual(expect(await httpRequest(port, "GET", `/api/secrets/${boundaryId}`), 200), Buffer.alloc(65536, 0x78));
  console.log("PASS: input validation, 64 KiB boundary, and chunked size enforcement");

  const failedId = await create();
  const marker = `dummy-d1-failure-${randomBytes(16).toString("hex")}`;
  sql(`CREATE TRIGGER reject_test_insert BEFORE INSERT ON secrets WHEN NEW.payload = '${marker}' BEGIN SELECT RAISE(ABORT, '${marker}'); END`);
  sql(`CREATE TRIGGER reject_test_consume BEFORE DELETE ON secrets WHEN OLD.id = '${failedId}' BEGIN SELECT RAISE(ABORT, '${marker}'); END`);
  assert.deepEqual(JSON.parse(expect(await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from(marker) }), 500).toString("utf8")), { error: "internal_server_error" });
  assert.deepEqual(JSON.parse(expect(await httpRequest(port, "GET", `/api/secrets/${failedId}`), 500).toString("utf8")), { error: "internal_server_error" });
  assert.equal(sql(`SELECT count(*) AS n FROM secrets WHERE id = '${failedId}'`)[0].n, 1);
  console.log("PASS: D1 insert/delete failures return generic 500; failed delete preserves row");
  console.log(`PASS: ${checks} HTTP responses checked against local Wrangler/D1`);
}
