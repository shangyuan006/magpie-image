import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pluginEntry from "../server/index.mjs";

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

test("Magpie plugin entrypoint returns immediately without blocking loadWait and binds options.port", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-plugin-entry-"));
  const port = await findFreePort();
  const options = { port, token: "entry-token-1234567890" };

  const started = Date.now();
  const hooks = await pluginEntry(
    {
      directory: tmpDir,
      magpie: { option: (k) => options[k] },
      client: { app: { log: () => {} } },
    },
    options,
  );
  const elapsed = Date.now() - started;

  assert.deepEqual(hooks, {});
  assert.ok(elapsed < 1000, `plugin entrypoint should return fast, took ${elapsed}ms`);

  // Wait for background HTTP listener to bind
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

  // Clean up via SIGTERM listener is not ideal in test runner; clean up dir after short pause
  process.emit("beforeExit", 0);
  await new Promise((r) => setTimeout(r, 120));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
