// Run local Wasm/D1 tests in fresh state, with only public dummy credentials.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { httpRequest, runLocalApiChecks, TEST_PUBLISH_TOKEN } from "./local-api.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_BIN = join(
  ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "wrangler.cmd" : "wrangler"
);

function wranglerCommand(subArgs) {
  if (existsSync(WRANGLER_BIN)) {
    return [WRANGLER_BIN, subArgs];
  }
  return ["npx", ["--no-install", "wrangler", ...subArgs]];
}

function signalProcessGroup(pid, signal) {
  if (!pid) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      if (err && err.code === "ESRCH") return false;
      throw err;
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    throw err;
  }
}

async function terminateProcessTree(child) {
  const pid = child.pid;
  const exited = new Promise((r) => {
    if (child.exitCode !== null || child.signalCode !== null) return r();
    child.once("exit", () => r());
  });
  signalProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const stillAlive = signalProcessGroup(pid, 0);
    if (!stillAlive && (child.exitCode !== null || child.signalCode !== null)) break;
    await sleep(50);
  }
  if (signalProcessGroup(pid, 0)) {
    signalProcessGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + 3000;
    while (Date.now() < killDeadline && signalProcessGroup(pid, 0)) {
      await sleep(50);
    }
  }
  await Promise.race([exited, sleep(1000)]);
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withServer(configPath, stateDir, env, enabled, token, fn) {
  const port = await freePort();
  const subArgs = [
    "dev", "--config", configPath, "--local", "--test-scheduled",
    "--persist-to", stateDir, "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", "0", "--log-level", "error",
  ];
  if (enabled !== null) subArgs.push("--var", `SERVICE_ENABLED:${enabled}`);
  if (token !== null) subArgs.push("--var", `PUBLISH_TOKEN:${token}`);

  const [cmd, args] = wranglerCommand(subArgs);
  const logStream = createWriteStream(join(stateDir, `worker-${port}.log`));
  const child = spawn(cmd, args, {
    cwd: ROOT,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);

  try {
    const deadline = Date.now() + 30000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Worker exited early; see ${stateDir}`);
      try {
        await httpRequest(port, "GET", "/missing", { authorization: null });
        ready = true;
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!ready) throw new Error(`Worker startup timed out; see ${stateDir}`);
    return await fn(port);
  } finally {
    await terminateProcessTree(child);
    await new Promise((r) => logStream.end(r));
  }
}

async function main() {
  if (!existsSync(join(ROOT, "build/worker/shim.mjs"))) {
    throw new Error("Run worker-build --release first");
  }
  mkdirSync(join(ROOT, ".local"), { recursive: true });
  const state = mkdtempSync(join(ROOT, ".local/verify-ci-"));
  const configPath = join(state, "wrangler.toml");
  writeFileSync(
    configPath,
    [
      'name = "veil-vault"',
      `main = ${JSON.stringify(join(ROOT, "build/worker/shim.mjs"))}`,
      'compatibility_date = "2026-10-05"',
      "workers_dev = false",
      "preview_urls = false",
      "send_metrics = false",
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "veil-vault"',
      'database_id = "00000000-0000-0000-0000-000000000000"',
      "[triggers]",
      'crons = ["0 * * * *"]',
      "[observability]",
      "enabled = false",
      "",
    ].join("\n"),
    "utf8"
  );

  const env = { ...process.env };
  delete env.CLOUDFLARE_API_TOKEN;
  delete env.CLOUDFLARE_ACCOUNT_ID;
  delete env.PUBLISH_TOKEN;
  env.WRANGLER_SEND_METRICS = "false";
  env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

  const [d1Cmd, d1Args] = wranglerCommand([
    "d1", "execute", "veil-vault", "--config", configPath, "--local",
    "--persist-to", state, "--file", join(ROOT, "schema.sql"),
  ]);
  execFileSync(d1Cmd, d1Args, { cwd: ROOT, env, stdio: "ignore", timeout: 60000 });

  for (const [enabled, token] of [[null, null], ["false", TEST_PUBLISH_TOKEN], ["TRUE", TEST_PUBLISH_TOKEN], ["true", null], ["true", "invalid-token"]]) {
    await withServer(configPath, state, env, enabled, token, async (port) => {
      const r1 = await httpRequest(port, "POST", "/api/secrets", { authorization: null });
      assert.equal(r1.status, 503);
      assert.deepEqual(JSON.parse(r1.body.toString("utf8")), { error: "service_unavailable" });
      if (enabled !== "true") {
        const r2 = await httpRequest(port, "GET", "/api/secrets/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", { authorization: null });
        assert.equal(r2.status, 503);
        assert.equal(r2.headers["cache-control"], "no-store");
      }
    });
  }
  console.log("PASS: disabled/missing/malformed configuration fails closed");

  let secretId;
  await withServer(configPath, state, env, "true", TEST_PUBLISH_TOKEN, async (port) => {
    const r = await httpRequest(port, "POST", "/api/secrets", { body: Buffer.from("pause-fixture"), contentType: "text/plain" });
    assert.equal(r.status, 201);
    secretId = JSON.parse(r.body.toString("utf8")).id;
  });
  const path = `/api/secrets/${secretId}`;
  await withServer(configPath, state, env, "false", TEST_PUBLISH_TOKEN, async (port) => {
    assert.equal((await httpRequest(port, "GET", path, { authorization: null })).status, 503);
  });
  await withServer(configPath, state, env, "true", null, async (port) => {
    const r1 = await httpRequest(port, "GET", path, { authorization: null });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.toString("utf8"), "pause-fixture");
    assert.equal((await httpRequest(port, "GET", path, { authorization: null })).status, 404);
  });
  console.log("PASS: stopping preserves ciphertext; receivers need no publisher token");

  await withServer(configPath, state, env, "true", TEST_PUBLISH_TOKEN, async (port) => {
    await runLocalApiChecks(state, port);
  });
  console.log(`Local test state retained at ${state}; all Workers stopped`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
