// Fail deployment preflight before any Cloudflare mutation. Never reads secrets.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  return s;
}

export function parseWranglerToml(text) {
  const config = {};
  let section = config;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[[") && line.endsWith("]]")) {
      const key = line.slice(2, -2).trim();
      if (!Array.isArray(config[key])) config[key] = [];
      const item = {};
      config[key].push(item);
      section = item;
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const key = line.slice(1, -1).trim();
      if (!config[key] || typeof config[key] !== "object") config[key] = {};
      section = config[key];
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    section[k] = parseScalar(v);
  }
  return config;
}

export function validate(config, { requireClosed = false } = {}) {
  const errors = [];
  if (config.name !== "veil-vault") errors.push("unexpected Worker name");
  if (config.workers_dev !== false || config.preview_urls !== false) {
    errors.push("workers.dev and preview URLs must be disabled");
  }
  const routes = config.routes;
  if (
    !Array.isArray(routes) ||
    routes.length !== 1 ||
    routes[0]?.pattern !== "api.veil-s.com" ||
    routes[0]?.custom_domain !== true
  ) {
    errors.push("expected only the api.veil-s.com Custom Domain");
  }
  const bindings = config.d1_databases;
  if (
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    bindings[0]?.binding !== "DB" ||
    bindings[0]?.database_name !== "veil-vault"
  ) {
    errors.push("expected a single veil-vault D1 binding named DB");
  } else {
    const raw = bindings[0]?.database_id;
    if (
      typeof raw !== "string" ||
      !UUID_RE.test(raw) ||
      raw.toLowerCase() === ZERO_UUID ||
      raw !== raw.toLowerCase()
    ) {
      errors.push("replace the production D1 placeholder with the approved database ID");
    }
  }
  const vars = config.vars || {};
  if (vars.SERVICE_ENABLED !== "true" && vars.SERVICE_ENABLED !== "false") {
    errors.push("SERVICE_ENABLED must be explicitly true or false");
  }
  if (requireClosed && vars.SERVICE_ENABLED !== "false") {
    errors.push("one-time closed deployment requires SERVICE_ENABLED=false");
  }
  if (Object.prototype.hasOwnProperty.call(vars, "PUBLISH_TOKEN")) {
    errors.push("PUBLISH_TOKEN must be a Worker secret, never a config variable");
  }
  const crons = config.triggers?.crons;
  if (!Array.isArray(crons) || crons.length !== 1 || crons[0] !== "0 * * * *") {
    errors.push("expected hourly cleanup");
  }
  if (config.observability?.enabled !== false) {
    errors.push("review invocation-log privacy before enabling observability");
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const requireClosed = process.argv.includes("--require-closed");
  const raw = readFileSync(resolve(ROOT, "wrangler.production.toml"), "utf8");
  const config = parseWranglerToml(raw);
  const errors = validate(config, { requireClosed });
  if (errors.length > 0) {
    for (const err of errors) console.error(`Deployment blocked: ${err}`);
    process.exit(1);
  }
  console.log(
    "Production config preflight passed; account, schema, secret, WAF and DNS still require verification"
  );
}
