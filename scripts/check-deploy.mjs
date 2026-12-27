// Fail deployment preflight before any Cloudflare mutation. Never reads secrets.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function decodeBasicString(content) {
  let out = "";
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= content.length) throw new Error("unterminated escape in TOML string");
    const esc = content[++i];
    switch (esc) {
      case "b": out += "\b"; break;
      case "t": out += "\t"; break;
      case "n": out += "\n"; break;
      case "f": out += "\f"; break;
      case "r": out += "\r"; break;
      case '"': out += '"'; break;
      case "\\": out += "\\"; break;
      case "u": {
        const hex = content.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("invalid \\u escape in TOML");
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 4;
        break;
      }
      case "U": {
        const hex = content.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error("invalid \\U escape in TOML");
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 8;
        break;
      }
      default:
        throw new Error(`unsupported TOML escape: \\${esc}`);
    }
  }
  return out;
}

function stripComment(rawLine) {
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (inBasic) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      if (rawLine.slice(i, i + 3) === '"""') {
        throw new Error("unsupported multiline basic TOML string");
      }
      inBasic = true;
    } else if (ch === "'") {
      if (rawLine.slice(i, i + 3) === "'''") {
        throw new Error("unsupported multiline literal TOML string");
      }
      inLiteral = true;
    } else if (ch === "#") {
      return rawLine.slice(0, i).trim();
    }
  }
  if (inBasic || inLiteral) throw new Error("unterminated TOML string");
  return rawLine.trim();
}

function findCharOutsideQuotes(str, target) {
  let inBasic = false;
  let inLiteral = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inBasic) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') inBasic = true;
    else if (ch === "'") inLiteral = true;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (ch === target && depthBracket === 0 && depthBrace === 0) return i;
  }
  return -1;
}

function splitTopLevel(str, delim) {
  const parts = [];
  let inBasic = false;
  let inLiteral = false;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inBasic) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') inBasic = true;
    else if (ch === "'") inLiteral = true;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (ch === delim && depthBracket === 0 && depthBrace === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  if (depthBracket !== 0 || depthBrace !== 0) {
    throw new Error("unbalanced TOML brackets or braces");
  }
  parts.push(str.slice(start));
  return parts;
}

function hasUnescapedDoubleQuote(inner) {
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\") i += 1;
    else if (inner[i] === '"') return true;
  }
  return false;
}

function parseKeySegment(raw) {
  const s = raw.trim();
  if (!s) throw new Error("empty TOML key segment");
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    if (hasUnescapedDoubleQuote(inner)) throw new Error(`invalid TOML basic key: ${s}`);
    return decodeBasicString(inner);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    const inner = s.slice(1, -1);
    if (inner.includes("'")) throw new Error(`invalid TOML literal key: ${s}`);
    return inner;
  }
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  throw new Error(`unsupported TOML key segment: ${s}`);
}

function parseKeyPath(raw) {
  return splitTopLevel(raw.trim(), ".").map((seg) => parseKeySegment(seg));
}

function newTable() {
  return Object.create(null);
}

function assignPath(target, path, value) {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i];
    if (cursor[seg] === undefined) {
      cursor[seg] = newTable();
    } else if (typeof cursor[seg] !== "object" || cursor[seg] === null || Array.isArray(cursor[seg])) {
      throw new Error(`TOML key conflict at ${seg}`);
    }
    cursor = cursor[seg];
  }
  cursor[path[path.length - 1]] = value;
}

function parseValue(raw) {
  const s = raw.trim();
  if (!s) throw new Error("missing TOML value");
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^[+-]?\d+$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    if (hasUnescapedDoubleQuote(inner)) {
      throw new Error(`invalid TOML basic string: ${s}`);
    }
    return decodeBasicString(inner);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    if (s.slice(1, -1).includes("'")) {
      throw new Error(`invalid TOML literal string: ${s}`);
    }
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitTopLevel(inner, ",");
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      const part = items[i].trim();
      if (!part && i === items.length - 1) continue;
      out.push(parseValue(part));
    }
    return out;
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const tbl = newTable();
    if (!inner) return tbl;
    for (const entry of splitTopLevel(inner, ",")) {
      const trimmed = entry.trim();
      if (!trimmed) throw new Error("empty entry in TOML inline table");
      const eq = findCharOutsideQuotes(trimmed, "=");
      if (eq === -1) throw new Error(`invalid TOML inline table entry: ${trimmed}`);
      assignPath(tbl, parseKeyPath(trimmed.slice(0, eq)), parseValue(trimmed.slice(eq + 1)));
    }
    return tbl;
  }
  throw new Error(`unsupported TOML value syntax: ${s}`);
}

export function parseWranglerToml(text) {
  const config = newTable();
  let section = config;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine);
    if (!line) continue;
    if (line.startsWith("[[") && line.endsWith("]]")) {
      const path = parseKeyPath(line.slice(2, -2));
      let cursor = config;
      for (let i = 0; i < path.length - 1; i += 1) {
        const seg = path[i];
        if (cursor[seg] === undefined) cursor[seg] = newTable();
        cursor = cursor[seg];
      }
      const leaf = path[path.length - 1];
      if (!Array.isArray(cursor[leaf])) cursor[leaf] = [];
      const item = newTable();
      cursor[leaf].push(item);
      section = item;
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const path = parseKeyPath(line.slice(1, -1));
      let cursor = config;
      for (const seg of path) {
        if (cursor[seg] === undefined) {
          cursor[seg] = newTable();
          cursor = cursor[seg];
        } else if (Array.isArray(cursor[seg])) {
          cursor = cursor[seg][cursor[seg].length - 1];
        } else if (typeof cursor[seg] === "object" && cursor[seg] !== null) {
          cursor = cursor[seg];
        } else {
          throw new Error(`TOML table conflict at ${seg}`);
        }
      }
      section = cursor;
      continue;
    }
    const eq = findCharOutsideQuotes(line, "=");
    if (eq === -1) throw new Error(`unsupported TOML statement: ${line}`);
    const keyPath = parseKeyPath(line.slice(0, eq));
    const val = parseValue(line.slice(eq + 1));
    assignPath(section, keyPath, val);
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
