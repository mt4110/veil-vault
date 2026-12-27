// Run a bounded dummy-data smoke test against api.veil-s.com.
// The publisher token is entered using a hidden terminal prompt, never an argument,
// environment variable or file. This test does not change WAF or access D1 directly.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import https from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "api.veil-s.com";
const PAYLOAD = Buffer.from("veil-vault-production-test-dummy-ciphertext", "utf8");
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readHiddenToken(promptText) {
  return new Promise((resolveToken, rejectToken) => {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
      rejectToken(new Error("non_tty"));
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const prevRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(prevRaw);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const byte of chunk) {
        if (byte === 3 || byte === 4) {
          cleanup();
          process.stdout.write("\n");
          rejectToken(new Error("cancelled"));
          return;
        }
        if (byte === 13 || byte === 10) {
          cleanup();
          process.stdout.write("\n");
          resolveToken(value);
          return;
        }
        if (byte === 127 || byte === 8) {
          value = value.slice(0, -1);
          continue;
        }
        if (byte >= 32 && byte <= 126) {
          value += String.fromCharCode(byte);
        }
      }
    };
    stdin.on("data", onData);
  });
}

function request(method, path, body = null, token = null) {
  // node:https never follows redirects or forwards credentials elsewhere.
  return new Promise((res, rej) => {
    const headers = {};
    if (body !== null) {
      headers["Content-Type"] = "text/plain; charset=utf-8";
      headers["Content-Length"] = String(body.length);
    }
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    const req = https.request(
      { host: HOST, port: 443, method, path, headers, timeout: 15000 },
      (resp) => {
        const chunks = [];
        resp.on("data", (c) => chunks.push(c));
        resp.on("end", () => {
          const lower = {};
          for (const [k, v] of Object.entries(resp.headers)) {
            lower[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
          }
          res({ status: resp.statusCode || 0, headers: lower, body: Buffer.concat(chunks) });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", rej);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function main() {
  if (!process.stdin.isTTY) {
    console.log("ERROR: Run this script in an interactive terminal. Do not pipe a token.");
    return 1;
  }
  let token;
  try {
    token = await readHiddenToken("PUBLISH_TOKEN (hidden input): ");
  } catch {
    console.log("Cancelled. No token was saved.");
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(token)) {
    console.log("ERROR: Expected 64 lowercase hexadecimal characters. Value was not saved.");
    return 1;
  }

  const report = { host: HOST, started_at: new Date().toISOString(), checks: [], passed: false };

  function expect(name, response, status, payload = null) {
    const { status: actual, headers, body } = response;
    let good =
      actual === status &&
      headers["cache-control"] === "no-store" &&
      headers["referrer-policy"] === "no-referrer" &&
      headers["x-content-type-options"] === "nosniff";
    if (payload !== null) {
      good = good && body.equals(payload);
    }
    report.checks.push({ name, status: actual, passed: good });
    console.log(`${good ? "PASS: " : "FAIL: "}${name} (HTTP ${actual})`);
    if (!good) throw new Error("unexpected response");
    return body;
  }

  async function create(name) {
    const body = expect(name, await request("POST", "/api/secrets", PAYLOAD, token), 201);
    const record = JSON.parse(body.toString("utf8"));
    if (
      typeof record.id !== "string" ||
      !UUID_V4_RE.test(record.id) ||
      record.expires_in_seconds !== 86400
    ) {
      throw new Error("unexpected creation metadata");
    }
    return `/api/secrets/${record.id.toLowerCase()}`;
  }

  try {
    // Separate batches to respect the existing 5 requests / 10 seconds WAF rule.
    await sleep(12000);
    expect("missing publisher token rejected", await request("POST", "/api/secrets", PAYLOAD), 401);
    expect(
      "invalid publisher token rejected",
      await request("POST", "/api/secrets", PAYLOAD, "invalid"),
      401
    );
    await sleep(12000);
    let path = await create("authenticated publish");
    expect("HEAD does not consume", await request("HEAD", path), 405, Buffer.alloc(0));
    expect("first GET returns dummy ciphertext", await request("GET", path), 200, PAYLOAD);
    expect("second GET returns 404", await request("GET", path), 404);
    await sleep(12000);
    path = await create("publish for concurrent consumption");
    await sleep(12000);

    const responses = await Promise.all(Array.from({ length: 4 }, () => request("GET", path)));
    const statuses = responses.map((r) => r.status);
    responses.forEach((response, index) => {
      const expected = response.status === 200 || response.status === 404 ? response.status : 404;
      expect(
        `concurrent GET ${index + 1}`,
        response,
        expected,
        response.status === 200 ? PAYLOAD : null
      );
    });
    const good =
      statuses.filter((s) => s === 200).length === 1 &&
      statuses.filter((s) => s === 404).length === 3;
    report.checks.push({ name: "exactly one concurrent success", passed: good });
    if (!good) throw new Error("concurrent result mismatch");
    report.passed = true;
  } catch {
    // No traceback, response body, bearer ID or token is written to output/report.
    report.passed = false;
    console.log("FAIL: Test stopped. No consume operation is retried; WAF remains enabled.");
  } finally {
    token = null;
    const directory = join(ROOT, ".local");
    mkdirSync(directory, { recursive: true });
    report.finished_at = new Date().toISOString();
    const destination = join(
      directory,
      `production-api-${randomUUID().replaceAll("-", "")}.json`
    );
    writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    console.log(`Result: ${destination}`);
  }
  return report.passed ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch(() => {
    console.log("Cancelled. No token was saved.");
    process.exit(1);
  });
