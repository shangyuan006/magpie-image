import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as pluginNamespace from "../server/index.mjs";

const pluginEntry = pluginNamespace.default;

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

test("server/index.mjs exposes ONLY default export so Magpie host.js servers() does not call helper functions", () => {
  assert.deepEqual(Object.keys(pluginNamespace), ["default"]);
  assert.equal(typeof pluginEntry, "function");
});

test("Magpie plugin entrypoint ignores boolean input.magpie.option(), enforces options.token, and stays bound to options.port", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-plugin-entry-"));
  const port = await findFreePort();
  const options = { port, token: "entry-token-1234567890" };

  const started = Date.now();
  // In real Magpie host.js:1709/2872, input.magpie.option(provider, key) returns boolean true/false, never undefined.
  const hooks = await pluginEntry(
    {
      directory: tmpDir,
      magpie: { option: () => false },
      client: { app: { log: () => {} } },
    },
    options,
  );
  const elapsed = Date.now() - started;

  assert.deepEqual(hooks, {});
  assert.ok(elapsed < 1000, `plugin entrypoint should return fast, took ${elapsed}ms`);

  let ok = false;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        ok = true;
        break;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  assert.equal(ok, true, "background service should become healthy on options.port");

  // Forged >= 16-char token MUST be rejected with 401
  const forged = await fetch(`http://127.0.0.1:${port}/api/stats`, {
    headers: { "X-Magpie-Image-Token": "AAAAAAAAAAAAAAAA" },
  });
  assert.equal(forged.status, 401);

  // Real options.token MUST succeed
  const valid = await fetch(`http://127.0.0.1:${port}/api/stats`, {
    headers: { "X-Magpie-Image-Token": options.token },
  });
  assert.equal(valid.status, 200);

  // When no token is configured in options, server MUST fail-closed even with a 16-char token
  const portNoTok = await findFreePort();
  await pluginEntry(
    {
      directory: tmpDir,
      magpie: { option: () => false },
      client: { app: { log: () => {} } },
    },
    { port: portNoTok },
  );
  let noTokReady = false;
  const deadline2 = Date.now() + 5000;
  while (Date.now() < deadline2) {
    try {
      const res = await fetch(`http://127.0.0.1:${portNoTok}/api/health`);
      if (res.ok) {
        noTokReady = true;
        break;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  assert.equal(noTokReady, true);
  const noTokStats = await fetch(`http://127.0.0.1:${portNoTok}/api/stats`, {
    headers: { "X-Magpie-Image-Token": "AAAAAAAAAAAAAAAA" },
  });
  assert.equal(noTokStats.status, 401);

  process.emit("beforeExit", 0);
  await new Promise((r) => setTimeout(r, 120));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
