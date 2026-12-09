import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorkbenchServer } from "../server/core.mjs";

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

async function startMockMagpieGateway() {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const ct = String(req.headers["content-type"] || "");

    seen.push({
      method: req.method,
      path: url.pathname + url.search,
      contentType: ct,
      bodyText: ct.includes("json") ? rawBody.toString("utf8") : `<binary ${rawBody.length}B>`,
    });

    if (url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "openai/gpt-image-2",
              object: "model",
              kind: "image",
              owned_by: "openai",
              display_name: "GPT Image 2",
              modalities: { input: ["text", "image"], output: ["image"] },
              supported_endpoint_types: ["image-generation", "image-edit"],
            },
            {
              id: "flux/flux-schnell",
              object: "model",
              kind: "image",
              owned_by: "flux",
              display_name: "FLUX Schnell",
              modalities: { input: ["text"], output: ["image"] },
              supported_endpoint_types: ["image-generation"],
              magpie_picked_only: true,
            },
            {
              id: "anthropic/claude-sonnet-4",
              object: "model",
              owned_by: "anthropic",
              display_name: "Claude Sonnet 4",
              modalities: { input: ["text", "image"], output: ["text"] },
            },
            {
              id: "group/art-pool",
              object: "model",
              owned_by: "group",
              display_name: "Art Pool",
            },
          ],
        }),
      );
      return;
    }

    if (url.pathname === "/v1/images/generations" || url.pathname === "/v1/images/edits") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              b64_json: TINY_PNG.toString("base64"),
              revised_prompt: "refined-by-upstream",
              size: "1024x1024",
              quality: "high",
              output_format: "png",
            },
          ],
        }),
      );
      return;
    }

    if (url.pathname === "/v1/chat/completions") {
      const parsed = JSON.parse(rawBody.toString("utf8"));
      const userMsg = parsed.messages?.[parsed.messages.length - 1]?.content;
      const isInspiration = JSON.stringify(parsed.messages).includes("JSON 数组");
      const content = isInspiration
        ? JSON.stringify([
            {
              title: "雨夜霓虹",
              summary: "透明伞下的黑猫与霓虹倒影",
              tags: ["电影感", "夜景"],
              recommendedRatio: "16:9",
            },
          ])
        : Array.isArray(userMsg)
          ? "一只站在湿润柏油路上的黑猫，霓虹蓝紫光影"
          : "电影感雨夜东京街头，柔和散景，高细节摄影";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content } }],
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((r) => srv.close(r)),
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("waitFor timeout");
}

test("full workbench API, security, SSE, text/edit generation, export, and prompt assistant", async () => {
  const gw = await startMockMagpieGateway();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-image-test-"));
  const token = "test-session-token-1234567890";
  const publicDir = path.join(tmpDir, "public");
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><html><body>ok</body></html>");

  const workbench = await createWorkbenchServer({
    dataDir: path.join(tmpDir, "data"),
    publicDir,
    gatewayUrl: gw.baseUrl,
    token,
  });
  const port = await workbench.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { "X-Magpie-Image-Token": token };

  try {
    // 1. Security checks: Host validation, CORS preflight, CSP header, Token enforcement
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/api/health", headers: { Host: "evil.example:3488" } },
        (res) => resolve(res.statusCode),
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);

    const optRes = await fetch(`${base}/api/tasks`, { method: "OPTIONS", headers: { Origin: "null" } });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "null");

    const evilCors = await fetch(`${base}/api/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(evilCors.headers.get("access-control-allow-origin"), null);
    const healthJson = await evilCors.json();
    assert.equal("dataDir" in (healthJson.runtime || {}), false);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") || "";
    assert.match(csp, new RegExp(`http://127\\.0\\.0\\.1:${port}`));
    assert.match(csp, /wails:/);

    const unauth = await fetch(`${base}/api/models`);
    assert.equal(unauth.status, 401);

    // Query token must NOT authorize write endpoints
    const queryWrite = await fetch(`${base}/api/tasks?token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "should fail" }),
    });
    assert.equal(queryWrite.status, 401);

    // SVG disguised as image must be rejected (prevents Stored XSS)
    const svgForm = new FormData();
    svgForm.append("files", new Blob(["<svg><script>alert(1)</script></svg>"], { type: "image/svg+xml" }), "xss.svg");
    const svgUpload = await fetch(`${base}/api/uploads`, {
      method: "POST",
      headers: authHeaders,
      body: svgForm,
    });
    assert.equal(svgUpload.status, 400);

    // Oversized Content-Length must be rejected early with 413
    const hugeStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/uploads",
          headers: {
            ...authHeaders,
            "Content-Type": "multipart/form-data; boundary=----test",
            "Content-Length": String(50 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", () => {
        // server may close socket after sending 413
      });
      req.end("tiny");
    });
    assert.equal(hugeStatus, 413);

    // 2. Model discovery (?kind=chat,image)
    const modelsRes = await fetch(`${base}/api/models`, { headers: authHeaders });
    assert.equal(modelsRes.status, 200);
    const models = await modelsRes.json();
    assert.equal(models.imageModels.length, 2);
    assert.equal(models.imageModels[0].supportsEdit, true);
    assert.equal(models.imageModels[1].pickedOnly, true);
    assert.equal(models.groups.length, 1);
    assert.equal(models.groups[0].id, "group/art-pool");

    // 3. Preferences & Presets persistence (including count/concurrency clamping)
    const prefRes = await fetch(`${base}/api/preferences`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ imageModel: "openai/gpt-image-2", ratio: "16:9", resolution: "2K", count: 99, concurrency: 99 }),
    });
    const prefJson = await prefRes.json();
    assert.equal(prefJson.preferences.ratio, "16:9");
    assert.equal(prefJson.preferences.count, 12);
    assert.equal(prefJson.preferences.concurrency, 4);

    const presetCreate = await fetch(`${base}/api/presets`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "海报预设", config: { ratio: "3:4", quality: "high" } }),
    });
    const presetData = await presetCreate.json();
    assert.equal(presetData.preset.name, "海报预设");

    // 4. Open single multiplexed SSE stream
    const sseEvents = [];
    const sseAbort = new AbortController();
    const ssePromise = fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, {
      signal: sseAbort.signal,
    }).then(async (res) => {
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
      assert.equal(res.headers.get("x-accel-buffering"), "no");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const f of frames) {
            const evMatch = f.match(/event:\s*(.+)/);
            if (evMatch) sseEvents.push(evMatch[1].trim());
          }
        }
      } catch {
        // aborted on cleanup
      }
    });

    // 5. Text-to-image batch (count=3, concurrency=2 -> 3 separate n=1 calls)
    const createRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "text-to-image",
        model: "openai/gpt-image-2",
        prompt: "雨夜东京街头黑猫",
        ratio: "16:9",
        resolution: "2K",
        quality: "auto",
        background: "auto",
        outputFormat: "auto",
        count: 3,
        concurrency: 2,
      }),
    });
    assert.equal(createRes.status, 201);
    const { task: createdTask } = await createRes.json();

    const finishedTask = await waitFor(async () => {
      const r = await fetch(`${base}/api/tasks/${createdTask.id}`, { headers: authHeaders });
      const d = await r.json();
      return d.task.status === "succeeded" ? d.task : null;
    });
    assert.equal(finishedTask.results.length, 3);
    assert.ok(finishedTask.results.every((r) => r.ok && r.revisedPrompt === "refined-by-upstream"));

    // Verify "auto" keys were omitted from upstream JSON payload
    const genCalls = gw.seen.filter((s) => s.path === "/v1/images/generations");
    assert.equal(genCalls.length, 3);
    const sentJson = JSON.parse(genCalls[0].bodyText);
    assert.equal(sentJson.size, "16:9");
    assert.equal(sentJson.resolution, "2K");
    assert.equal("quality" in sentJson, false);
    assert.equal("background" in sentJson, false);
    assert.equal("output_format" in sentJson, false);

    // Verify image serving carries sandbox CSP + export to persistent volume
    const imgRes = await fetch(`${base}/api/tasks/${createdTask.id}/images/0?token=${encodeURIComponent(token)}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.equal(imgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(imgBuf, TINY_PNG);

    const exportRes = await fetch(`${base}/api/tasks/${createdTask.id}/images/0/export`, {
      method: "POST",
      headers: authHeaders,
    });
    const exportData = await exportRes.json();
    assert.equal(exportData.ok, true);
    assert.equal(fs.existsSync(exportData.exported.path), true);

    // 6. Use result as reference -> image-to-image (both multipart & JSON with non-string extra)
    const fromRes = await fetch(`${base}/api/uploads/from-result`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: createdTask.id, index: 0 }),
    });
    const { upload } = await fromRes.json();
    assert.ok(upload.id);

    const editMultipart = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "image-to-image",
        model: "openai/gpt-image-2",
        prompt: "改成晴天油画风",
        customSize: "1536x1024",
        resolution: "4K", // should be omitted because customSize is set
        uploadIds: [upload.id],
      }),
    });
    const { task: editTask1 } = await editMultipart.json();
    await waitFor(async () => {
      const r = await fetch(`${base}/api/tasks/${editTask1.id}`, { headers: authHeaders });
      const d = await r.json();
      return d.task.status === "succeeded" ? d.task : null;
    });

    const editJsonExtra = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "image-to-image",
        model: "openai/gpt-image-2",
        prompt: "保持构图加雪花",
        extraJson: '{"seed": 42, "preserve_face": true}',
        uploadIds: [upload.id],
      }),
    });
    const { task: editTask2 } = await editJsonExtra.json();
    await waitFor(async () => {
      const r = await fetch(`${base}/api/tasks/${editTask2.id}`, { headers: authHeaders });
      const d = await r.json();
      return d.task.status === "succeeded" ? d.task : null;
    });

    const editCalls = gw.seen.filter((s) => s.path === "/v1/images/edits");
    assert.equal(editCalls.length, 2);
    assert.match(editCalls[0].contentType, /multipart\/form-data/);
    assert.match(editCalls[1].contentType, /application\/json/);
    const jsonEditBody = JSON.parse(editCalls[1].bodyText);
    assert.equal(jsonEditBody.seed, 42);
    assert.equal(jsonEditBody.preserve_face, true);
    assert.ok(Array.isArray(jsonEditBody.images) && jsonEditBody.images[0].startsWith("data:image/png;base64,"));

    // 7. Prompt assistant: text expand, image reverse from history result, inspiration, refine v2
    const expandRes = await fetch(`${base}/api/prompt-assistant/text-to-prompt`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ idea: "雨夜黑猫", style: "cinematic", ratio: "16:9", language: "zh" }),
    });
    const expandData = await expandRes.json();
    assert.equal(expandData.session.versions.length, 1);

    const refineRes = await fetch(`${base}/api/prompt-assistant/sessions/${expandData.session.id}/refine`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "增加冷暖对比光影" }),
    });
    const refineData = await refineRes.json();
    assert.equal(refineData.session.versions.length, 2);

    const reverseRes = await fetch(`${base}/api/prompt-assistant/image-to-prompt`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ sourceType: "result", taskId: createdTask.id, imageIndex: 0, language: "zh" }),
    });
    const reverseData = await reverseRes.json();
    assert.ok(reverseData.prompt.includes("黑猫"));

    const inspRes = await fetch(`${base}/api/prompt-assistant/inspiration/ideas`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ category: "场景", mood: "梦幻", style: "电影感" }),
    });
    const inspData = await inspRes.json();
    assert.equal(inspData.ideas[0].title, "雨夜霓虹");

    // Verify SSE received snapshot & task events
    assert.ok(sseEvents.includes("snapshot"));
    assert.ok(sseEvents.includes("task:done"));

    sseAbort.abort();
    await ssePromise;

    // 8. Storage usage, stats.models, cursor pagination, and delete cleanup
    const statsRes = await fetch(`${base}/api/stats`, { headers: authHeaders });
    const statsJson = await statsRes.json();
    assert.ok(statsJson.stats.models.includes("openai/gpt-image-2"));

    const storageRes = await fetch(`${base}/api/storage`, { headers: authHeaders });
    const storageJson = await storageRes.json();
    assert.equal(storageJson.ok, true);
    assert.ok(storageJson.usage.totalBytes > 0);
    assert.ok(storageJson.usage.outputsBytes > 0);

    // Cursor pagination over the 3 tasks created so far
    const page1 = await (await fetch(`${base}/api/tasks?limit=2`, { headers: authHeaders })).json();
    assert.equal(page1.tasks.length, 2);
    assert.equal(page1.hasMore, true);
    const tail = page1.tasks[page1.tasks.length - 1];
    const page2 = await (
      await fetch(
        `${base}/api/tasks?limit=2&beforeCreatedAt=${encodeURIComponent(tail.createdAt)}&beforeId=${encodeURIComponent(tail.id)}`,
        { headers: authHeaders },
      )
    ).json();
    assert.equal(page2.tasks.length, 1);
    assert.equal(page2.hasMore, false);
    assert.notEqual(page2.tasks[0].id, page1.tasks[0].id);
    assert.notEqual(page2.tasks[0].id, page1.tasks[1].id);

    // Delete task cleans up output files & reference snapshots
    const delRes = await fetch(`${base}/api/tasks/${editTask1.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(tmpDir, "data", "job_refs", editTask1.id)), false);
  } finally {
    await workbench.close();
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("restart recovery marks leftover running/queued tasks as interrupted", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-image-recover-"));
  const dataDir = path.join(tmpDir, "data");
  const srv1 = await createWorkbenchServer({ dataDir });
  srv1.db.createTask({
    id: "task_stale_1",
    mode: "text-to-image",
    model: "openai/gpt-image-2",
    prompt: "stale task",
    params: {},
    references: [],
    count: 1,
    concurrency: 1,
    status: "running",
    stage: "generating",
    progress: 40,
    favorite: false,
    error: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await srv1.close();

  const srv2 = await createWorkbenchServer({ dataDir });
  // Before binding the port (e.g. while a retiring host still owns it), do not mark active tasks interrupted yet.
  assert.equal(srv2.db.getTask("task_stale_1").status, "running");
  await srv2.listen(0);
  const recovered = srv2.db.getTask("task_stale_1");
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.results[0].status, "interrupted");
  await srv2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("deleting a running task or closing server mid-flight leaves no FK errors or orphan files", async () => {
  const slowGw = http.createServer((req, res) => {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }));
    }, 180);
  });
  await new Promise((r) => slowGw.listen(0, "127.0.0.1", r));
  const gwPort = slowGw.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-image-race-"));
  const dataDir = path.join(tmpDir, "data");
  const srv = await createWorkbenchServer({
    dataDir,
    gatewayUrl: `http://127.0.0.1:${gwPort}`,
    token: "race-token-1234567890",
  });

  try {
    const t1 = srv.queue.createTask({
      mode: "text-to-image",
      model: "openai/gpt-image-2",
      prompt: "delete while running",
      count: 2,
      concurrency: 2,
    });
    await new Promise((r) => setTimeout(r, 30));
    srv.queue.deleteTask(t1.id);
    await new Promise((r) => setTimeout(r, 260));

    // Verify no orphan output files left behind
    const outputsRoot = path.join(dataDir, "outputs");
    const files = fs.readdirSync(outputsRoot, { recursive: true }).filter((f) => String(f).endsWith(".png"));
    assert.equal(files.length, 0);

    // Start another task and immediately close server mid-flight
    srv.queue.createTask({
      mode: "text-to-image",
      model: "openai/gpt-image-2",
      prompt: "close while running",
      count: 1,
      concurrency: 1,
    });
    await new Promise((r) => setTimeout(r, 20));
    await srv.close();
  } finally {
    await new Promise((r) => slowGw.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("partial_failed retry failedOnly, cancelTask, customSize normalization, cleanup-failed and batch-delete", async () => {
  let imgCalls = 0;
  const flakyGw = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === "/v1/images/generations") {
      imgCalls += 1;
      if (imgCalls === 2) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "transient upstream error" } }));
        return;
      }
      if (imgCalls === 4) {
        // slow call to test cancelTask
        setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }));
        }, 500);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => flakyGw.listen(0, "127.0.0.1", r));
  const gwPort = flakyGw.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-image-retry-"));
  const token = "retry-session-token-1234567890";
  const srv = await createWorkbenchServer({
    dataDir: path.join(tmpDir, "data"),
    gatewayUrl: `http://127.0.0.1:${gwPort}`,
    token,
  });
  const port = await srv.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { "X-Magpie-Image-Token": token, "Content-Type": "application/json" };

  try {
    // 1. Create count=2 task with customSize containing unicode ×; second call fails -> partial_failed
    const cRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        mode: "text-to-image",
        model: "openai/gpt-image-2",
        prompt: "partial failure test",
        customSize: "1024×1024",
        count: 2,
        concurrency: 1,
      }),
    });
    assert.equal(cRes.status, 201);
    const { task: partial } = await cRes.json();
    assert.equal(partial.params.customSize, "1024x1024");

    const donePartial = await waitFor(async () => {
      const d = await (await fetch(`${base}/api/tasks/${partial.id}`, { headers: authHeaders })).json();
      return d.task.status === "partial_failed" ? d.task : null;
    });
    assert.equal(donePartial.results.filter((r) => r.ok).length, 1);
    assert.equal(donePartial.results.filter((r) => !r.ok).length, 1);

    // 2. Retry failedOnly -> creates a count=1 task and succeeds
    const retryRes = await fetch(`${base}/api/tasks/${partial.id}/retry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ failedOnly: true }),
    });
    assert.equal(retryRes.status, 201);
    const { task: retried } = await retryRes.json();
    assert.equal(retried.count, 1);
    await waitFor(async () => {
      const d = await (await fetch(`${base}/api/tasks/${retried.id}`, { headers: authHeaders })).json();
      return d.task.status === "succeeded" ? d.task : null;
    });

    // 3. Cancel an active slow task -> status becomes cancelled, then cleanup-failed removes it
    const slowRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "slow cancel me", model: "openai/gpt-image-2", count: 1 }),
    });
    const { task: slowTask } = await slowRes.json();
    await new Promise((r) => setTimeout(r, 30));
    const cancelRes = await fetch(`${base}/api/tasks/${slowTask.id}/cancel`, {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(cancelRes.status, 200);
    await waitFor(async () => {
      const d = await (await fetch(`${base}/api/tasks/${slowTask.id}`, { headers: authHeaders })).json();
      return d.task.status === "cancelled" ? d.task : null;
    });

    const cleanRes = await fetch(`${base}/api/tasks/cleanup-failed`, {
      method: "POST",
      headers: authHeaders,
    });
    const cleanData = await cleanRes.json();
    assert.equal(cleanData.ok, true);
    assert.equal(cleanData.deletedCount, 1);

    // 4. Batch delete the remaining two tasks
    const batchRes = await fetch(`${base}/api/tasks/batch-delete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ids: [partial.id, retried.id] }),
    });
    const batchData = await batchRes.json();
    assert.equal(batchData.ok, true);
    assert.equal(batchData.deletedCount, 2);
    assert.equal(batchData.stats.totalTasks, 0);
  } finally {
    await srv.close();
    await new Promise((r) => flakyGw.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
