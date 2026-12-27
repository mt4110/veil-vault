import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parseWranglerToml, ROOT, validate } from "../scripts/check-deploy.mjs";

function baseConfig() {
  const cfg = parseWranglerToml(
    readFileSync(resolve(ROOT, "wrangler.production.toml"), "utf8")
  );
  cfg.d1_databases[0].database_id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  cfg.vars.SERVICE_ENABLED = "false";
  return cfg;
}

test("valid closed and enabled config passes", () => {
  const cfg = baseConfig();
  assert.deepEqual(validate(cfg), []);
  cfg.vars.SERVICE_ENABLED = "true";
  assert.deepEqual(validate(cfg), []);
});

test("unsafe config mutations are rejected", () => {
  const cases = [
    ["workers_dev", true],
    ["preview_urls", true],
    ["routes", [{ pattern: "other.example.com", custom_domain: true }]],
    ["d1_databases", []],
    ["vars", { SERVICE_ENABLED: "true", PUBLISH_TOKEN: "public-fixture" }],
    ["vars", {}],
    ["triggers", {}],
    ["observability", { enabled: true }],
  ];
  for (const [key, val] of cases) {
    const cfg = baseConfig();
    cfg[key] = val;
    assert.ok(validate(cfg).length > 0, `expected error for ${key}`);
  }
});

test("one-time deploy requires SERVICE_ENABLED=false", () => {
  const cfg = baseConfig();
  assert.deepEqual(validate(cfg, { requireClosed: true }), []);
  cfg.vars.SERVICE_ENABLED = "true";
  assert.ok(validate(cfg, { requireClosed: true }).length > 0);
  assert.deepEqual(validate(cfg), []);
});

test("placeholder and malformed database IDs are rejected", () => {
  for (const id of ["00000000-0000-0000-0000-000000000000", "not-a-uuid", null]) {
    const cfg = baseConfig();
    cfg.d1_databases[0].database_id = id;
    assert.ok(validate(cfg).length > 0);
  }
});

test("quoted, escaped, dotted, and inline-table PUBLISH_TOKEN keys cannot bypass guard", () => {
  const baseToml = readFileSync(resolve(ROOT, "wrangler.production.toml"), "utf8");
  const bypasses = [
    `${baseToml}\n[vars]\n"PUBLISH_TOKEN" = "public-token"\n`,
    `${baseToml}\n[vars]\n'PUBLISH_TOKEN' = 'public-token'\n`,
    `${baseToml}\n[vars]\n"\\u0050UBLISH_TOKEN" = "public-token"\n`,
    `${baseToml}\n["vars"]\n"PUBLISH_TOKEN" = "public-token"\n`,
    `vars."PUBLISH_TOKEN" = "public-token"\n${baseToml}`,
    `vars = { SERVICE_ENABLED = "true", "PUBLISH_TOKEN" = "public-token" }\n` +
      baseToml.replace(/\[vars\][\s\S]*?SERVICE_ENABLED = "true"/, ""),
  ];
  for (const text of bypasses) {
    const cfg = parseWranglerToml(text);
    const errs = validate(cfg);
    assert.ok(
      errs.some((e) => e.includes("PUBLISH_TOKEN")),
      `expected PUBLISH_TOKEN rejection for:\n${text}`
    );
  }
});

test("unsupported TOML syntax fails closed", () => {
  assert.throws(() => parseWranglerToml('name = """multi\nline"""\n'));
  assert.throws(() => parseWranglerToml("invalid line without equals\n"));
});
