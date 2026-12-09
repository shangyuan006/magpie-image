import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_REFERENCE_IMAGES, MAX_UPLOAD_BYTES, mimeFromExtension } from "./storage.mjs";

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

const MEDIA_SANDBOX_CSP = "default-src 'none'; sandbox";

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === "null") return true; // sandbox="allow-scripts" iframe opaque origin
  return (
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin) ||
    /^wails:\/\//i.test(origin)
  );
}

function buildServiceCsp(hostHeader) {
  // Include explicit loopback origins alongside 'self' so macOS WKWebView desktop
  // sandbox iframes (opaque origin, direct to 127.0.0.1:<port>) don't block ./assets or fetch.
  const host = String(hostHeader || "127.0.0.1:3488").trim().toLowerCase();
  const portMatch = host.match(/:(\d+)$/);
  const portSuffix = portMatch ? `:${portMatch[1]}` : "";
  const origins = `http://127.0.0.1${portSuffix} http://localhost${portSuffix}`;
  const wsOrigins = `ws://127.0.0.1${portSuffix} ws://localhost${portSuffix}`;
  return [
    `default-src 'self' ${origins}`,
    `script-src 'self' ${origins}`,
    `style-src 'self' ${origins} 'unsafe-inline'`,
    `img-src 'self' ${origins} data: blob:`,
    `connect-src 'self' ${origins} ${wsOrigins}`,
    `font-src 'self' ${origins} data:`,
    "frame-ancestors https: http: wails:",
  ].join("; ");
}

function setCommonHeaders(req, res, { isHtml = false, isUserMedia = false } = {}) {
  const origin = String(req.headers.origin || "").trim();
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Magpie-Image-Token, Last-Event-ID");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (isUserMedia) {
    res.setHeader("Content-Security-Policy", MEDIA_SANDBOX_CSP);
  } else if (isHtml) {
    res.setHeader("Content-Security-Policy", buildServiceCsp(req.headers.host));
    res.setHeader("Cache-Control", "no-cache");
  }
}

function sendJson(req, res, status, data) {
  if (res.headersSent || res.writableEnded) return;
  setCommonHeaders(req, res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function sendError(req, res, status, message, code = "ERROR") {
  sendJson(req, res, status, { ok: false, code, message: String(message || "请求失败") });
}

function isAllowedHost(hostHeader) {
  const host = String(hostHeader || "").trim().toLowerCase();
  if (!host) return false;
  return (
    /^127\.0\.0\.1(?::\d+)?$/.test(host) ||
    /^localhost(?::\d+)?$/.test(host) ||
    /^\[::1\](?::\d+)?$/.test(host)
  );
}

async function readBodyBuffer(req, maxBytes = 40 * 1024 * 1024) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    const err = new Error("请求体过大");
    err.status = 413;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("请求体过大");
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function createRequestAbortSignal(req, res) {
  const ac = new AbortController();
  const abort = () => {
    if (!res.writableEnded && !ac.signal.aborted) {
      ac.abort(new Error("客户端已断开连接"));
    }
  };
  req.once("aborted", abort);
  res.once("close", abort);
  return {
    signal: ac.signal,
    cleanup() {
      req.off("aborted", abort);
      res.off("close", abort);
    },
  };
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    const err = new Error("请求体不是有效 JSON");
    err.status = 400;
    throw err;
  }
}

async function readMultipartFiles(req, maxBytes = 64 * 1024 * 1024) {
  const ct = String(req.headers["content-type"] || "");
  if (!ct.toLowerCase().includes("multipart/form-data")) {
    const err = new Error("请使用 multipart/form-data 上传图片");
    err.status = 415;
    throw err;
  }
  const buf = await readBodyBuffer(req, maxBytes);
  const webReq = new Request("http://127.0.0.1/upload", {
    method: "POST",
    headers: { "content-type": ct },
    body: buf,
  });
  const form = await webReq.formData();
  const files = [];
  for (const [, value] of form.entries()) {
    if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
      if (files.length >= MAX_REFERENCE_IMAGES) {
        const err = new Error(`单次最多上传 ${MAX_REFERENCE_IMAGES} 张参考图`);
        err.status = 400;
        throw err;
      }
      const bytes = Buffer.from(await value.arrayBuffer());
      files.push({
        originalName: value.name || "reference.png",
        bytes,
      });
    }
  }
  return files;
}

function constantTimeMatch(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function streamFile(req, res, absPath, { contentType, cacheControl = "", isHtml = false, isUserMedia = false }) {
  let stat;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      sendError(req, res, 404, "文件不存在", "NOT_FOUND");
      return;
    }
  } catch {
    sendError(req, res, 404, "文件不存在", "NOT_FOUND");
    return;
  }

  setCommonHeaders(req, res, { isHtml, isUserMedia });
  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", String(stat.size));
  if (cacheControl) res.setHeader("Cache-Control", cacheControl);

  if (req.method === "HEAD") {
    res.end();
    return;
  }

  const rs = fs.createReadStream(absPath);
  const cleanup = () => {
    if (!rs.destroyed) rs.destroy();
  };
  res.once("close", cleanup);
  rs.once("error", () => {
    cleanup();
    if (!res.headersSent) {
      sendError(req, res, 404, "读取文件失败", "READ_ERROR");
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  rs.pipe(res);
}

function serveStaticFile(req, res, publicDir, pathname) {
  let rel = "";
  try {
    rel = decodeURIComponent(pathname || "/").replace(/^\/+/, "");
  } catch {
    sendError(req, res, 400, "无效路径", "BAD_PATH");
    return;
  }
  if (!rel) rel = "index.html";
  const normalized = path.normalize(rel);
  if (normalized.startsWith("..") || path.isAbsolute(normalized)) {
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }
  let target = path.resolve(publicDir, normalized);
  const root = path.resolve(publicDir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    const indexFile = path.join(root, "index.html");
    if (!fs.existsSync(indexFile)) {
      setCommonHeaders(req, res, { isHtml: true });
      res.statusCode = 503;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("前端尚未构建，请先运行 npm run build:web");
      return;
    }
    target = indexFile;
  }
  const ext = path.extname(target).toLowerCase();
  const isHtml = ext === ".html";
  streamFile(req, res, target, {
    contentType: STATIC_MIME[ext] || "application/octet-stream",
    cacheControl: !isHtml && rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "",
    isHtml,
  });
}

function allowsQueryToken(method, pathname) {
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    pathname === "/api/events" ||
    /^\/api\/uploads\/[^/]+\/image$/.test(pathname) ||
    /^\/api\/tasks\/[^/]+\/(images|refs)\/\d+$/.test(pathname)
  );
}

export function createHttpHandler({
  db,
  storage,
  magpie,
  queue,
  promptAssistant,
  publicDir,
  getToken,
  allowUnauthenticated = false,
  getRuntimeInfo,
}) {
  return async function handleRequest(req, res) {
    try {
      if (!isAllowedHost(req.headers.host)) {
        sendError(req, res, 403, "Forbidden Host", "INVALID_HOST");
        return;
      }

      if (req.method === "OPTIONS") {
        setCommonHeaders(req, res);
        res.statusCode = 204;
        res.end();
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (pathname === "/api/health" && method === "GET") {
        const gw = await magpie.health();
        const info = getRuntimeInfo?.() || {};
        sendJson(req, res, 200, {
          ok: true,
          gateway: { ok: gw.ok, status: gw.status },
          runtime: { port: info.port, driver: info.driver },
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        const expectedToken = String(getToken?.() || "").trim();
        const headerTok = String(req.headers["x-magpie-image-token"] || "").trim();
        const queryTok = allowsQueryToken(method, pathname)
          ? String(url.searchParams.get("token") || "").trim()
          : "";
        const provided = headerTok || queryTok;

        if (expectedToken) {
          if (!constantTimeMatch(provided, expectedToken)) {
            sendError(req, res, 401, "会话 Token 无效或缺失，请重新从 Magpie 侧边栏打开", "UNAUTHORIZED");
            return;
          }
        } else if (!allowUnauthenticated) {
          sendError(req, res, 401, "插件会话 Token 尚未初始化，请重新从 Magpie 侧边栏打开", "TOKEN_NOT_INITIALIZED");
          return;
        }
      }

      // ---- Models ----
      if (pathname === "/api/models" && method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        const data = await magpie.listModels({ force });
        sendJson(req, res, 200, { ok: true, ...data });
        return;
      }

      // ---- Preferences ----
      if (pathname === "/api/preferences" && method === "GET") {
        sendJson(req, res, 200, { ok: true, preferences: db.getPreferences() });
        return;
      }
      if (pathname === "/api/preferences" && (method === "PUT" || method === "POST")) {
        const body = await readJsonBody(req);
        sendJson(req, res, 200, { ok: true, preferences: db.savePreferences(body) });
        return;
      }

      // ---- Presets ----
      if (pathname === "/api/presets" && method === "GET") {
        sendJson(req, res, 200, { ok: true, presets: db.listPresets() });
        return;
      }
      if (pathname === "/api/presets" && method === "POST") {
        const body = await readJsonBody(req);
        const name = String(body.name || "").trim();
        if (!name) {
          sendError(req, res, 400, "预设名称不能为空");
          return;
        }
        const preset = db.savePreset({
          id: String(body.id || `preset_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`),
          name: name.slice(0, 60),
          config: body.config || {},
        });
        sendJson(req, res, 200, { ok: true, preset });
        return;
      }
      let m = pathname.match(/^\/api\/presets\/([^/]+)$/);
      if (m && method === "DELETE") {
        const deleted = db.deletePreset(decodeURIComponent(m[1]));
        if (!deleted) {
          sendError(req, res, 404, "预设不存在");
          return;
        }
        sendJson(req, res, 200, { ok: true });
        return;
      }

      // ---- Reference Uploads ----
      if (pathname === "/api/uploads" && method === "GET") {
        sendJson(req, res, 200, { ok: true, uploads: db.listUploads() });
        return;
      }
      if (pathname === "/api/uploads" && method === "POST") {
        const files = await readMultipartFiles(req, Math.min(40 * 1024 * 1024, MAX_UPLOAD_BYTES * MAX_REFERENCE_IMAGES));
        if (files.length === 0) {
          sendError(req, res, 400, "未找到上传的图片文件");
          return;
        }
        const saved = [];
        for (const f of files) {
          const item = storage.saveUpload(f);
          saved.push(db.saveUpload(item));
        }
        sendJson(req, res, 200, { ok: true, uploads: saved });
        return;
      }
      if (pathname === "/api/uploads/from-result" && method === "POST") {
        const body = await readJsonBody(req);
        const task = db.getTask(String(body.taskId || ""));
        if (!task) {
          sendError(req, res, 404, "源任务不存在");
          return;
        }
        const resItem = task.results.find((r) => r.index === Number(body.index) && r.ok && r.relPath);
        if (!resItem) {
          sendError(req, res, 404, "源结果图不存在");
          return;
        }
        const abs = storage.resolveOutputPath(resItem.relPath);
        let bytes;
        try {
          bytes = await fs.promises.readFile(abs);
        } catch {
          sendError(req, res, 404, "源结果图文件不存在");
          return;
        }
        const item = storage.saveUpload({
          originalName: resItem.fileName || `${task.id}-${resItem.index + 1}.png`,
          bytes,
        });
        const upload = db.saveUpload(item);
        sendJson(req, res, 200, { ok: true, upload });
        return;
      }
      m = pathname.match(/^\/api\/uploads\/([^/]+)\/image$/);
      if (m && (method === "GET" || method === "HEAD")) {
        const up = db.getUpload(decodeURIComponent(m[1]));
        if (!up) {
          sendError(req, res, 404, "参考图不存在");
          return;
        }
        const abs = storage.resolveUploadPath(up.fileName);
        streamFile(req, res, abs, {
          contentType: up.mime || mimeFromExtension(up.fileName),
          cacheControl: "private, max-age=86400",
          isUserMedia: true,
        });
        return;
      }
      m = pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (m && method === "DELETE") {
        const deleted = db.deleteUpload(decodeURIComponent(m[1]));
        if (!deleted) {
          sendError(req, res, 404, "参考图不存在");
          return;
        }
        storage.deleteUploadFile(deleted.fileName);
        sendJson(req, res, 200, { ok: true });
        return;
      }

      // ---- Tasks, Stats & Storage ----
      if (pathname === "/api/stats" && method === "GET") {
        sendJson(req, res, 200, { ok: true, stats: db.getStats() });
        return;
      }
      if (pathname === "/api/storage" && method === "GET") {
        const usage = await storage.getUsage();
        sendJson(req, res, 200, { ok: true, usage });
        return;
      }
      if (pathname === "/api/tasks" && method === "GET") {
        const page = db.listTasksPage({
          limit: Number(url.searchParams.get("limit") || 40),
          activeOnly: url.searchParams.get("active") === "1",
          favoriteOnly: url.searchParams.get("favorite") === "1",
          mode: url.searchParams.get("mode") || "",
          model: url.searchParams.get("model") || "",
          q: url.searchParams.get("q") || "",
          beforeCreatedAt: url.searchParams.get("beforeCreatedAt") || "",
          beforeId: url.searchParams.get("beforeId") || "",
        });
        sendJson(req, res, 200, { ok: true, tasks: page.tasks, hasMore: page.hasMore, stats: db.getStats() });
        return;
      }
      if (pathname === "/api/tasks" && method === "POST") {
        const body = await readJsonBody(req);
        const task = queue.createTask({
          mode: body.mode,
          model: body.model,
          prompt: body.prompt,
          ratio: body.ratio,
          resolution: body.resolution,
          customSize: body.customSize,
          quality: body.quality,
          background: body.background,
          outputFormat: body.outputFormat,
          count: body.count,
          concurrency: body.concurrency,
          extra: body.extra,
          extraJson: body.extraJson,
          uploadIds: body.uploadIds,
        });
        sendJson(req, res, 201, { ok: true, task, stats: db.getStats() });
        return;
      }
      if (pathname === "/api/tasks/cleanup-failed" && method === "POST") {
        const { deletedCount, stats } = queue.cleanupFailedTasks();
        const usage = await storage.getUsage();
        sendJson(req, res, 200, { ok: true, deletedCount, stats, usage });
        return;
      }
      if (pathname === "/api/tasks/batch-delete" && method === "POST") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.ids) || body.ids.length === 0) {
          sendError(req, res, 400, "请选择要删除的任务");
          return;
        }
        const { deletedCount, stats } = queue.deleteTasks(body.ids);
        const usage = await storage.getUsage();
        sendJson(req, res, 200, { ok: true, deletedCount, stats, usage });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (m && method === "GET") {
        const task = db.getTask(decodeURIComponent(m[1]));
        if (!task) {
          sendError(req, res, 404, "任务不存在");
          return;
        }
        sendJson(req, res, 200, { ok: true, task });
        return;
      }
      if (m && method === "DELETE") {
        const task = queue.deleteTask(decodeURIComponent(m[1]));
        sendJson(req, res, 200, { ok: true, task, stats: db.getStats() });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      if (m && method === "POST") {
        const task = queue.cancelTask(decodeURIComponent(m[1]));
        sendJson(req, res, 200, { ok: true, task, stats: db.getStats() });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/retry$/);
      if (m && method === "POST") {
        const body = await readJsonBody(req);
        const task = queue.retryTask(decodeURIComponent(m[1]), { failedOnly: Boolean(body.failedOnly) });
        sendJson(req, res, 201, { ok: true, task, stats: db.getStats() });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/favorite$/);
      if (m && method === "POST") {
        const body = await readJsonBody(req);
        const task = queue.toggleFavorite(decodeURIComponent(m[1]), body.favorite);
        sendJson(req, res, 200, { ok: true, task });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/images\/(\d+)$/);
      if (m && (method === "GET" || method === "HEAD")) {
        const task = db.getTask(decodeURIComponent(m[1]));
        const idx = Number(m[2]);
        const item = task?.results?.find((r) => r.index === idx && r.ok && r.relPath);
        if (!item) {
          sendError(req, res, 404, "结果图片不存在");
          return;
        }
        const abs = storage.resolveOutputPath(item.relPath);
        streamFile(req, res, abs, {
          contentType: item.mime || mimeFromExtension(item.fileName),
          cacheControl: "private, max-age=31536000, immutable",
          isUserMedia: true,
        });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/images\/(\d+)\/export$/);
      if (m && method === "POST") {
        const task = db.getTask(decodeURIComponent(m[1]));
        const idx = Number(m[2]);
        const item = task?.results?.find((r) => r.index === idx && r.ok && r.relPath);
        if (!item) {
          sendError(req, res, 404, "结果图片不存在");
          return;
        }
        const exported = await storage.exportOutputImage({
          relPath: item.relPath,
          mime: item.mime,
          prompt: task.prompt,
          taskId: task.id,
          index: idx,
        });
        sendJson(req, res, 200, { ok: true, exported });
        return;
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/refs\/(\d+)$/);
      if (m && (method === "GET" || method === "HEAD")) {
        const task = db.getTask(decodeURIComponent(m[1]));
        const idx = Number(m[2]);
        const ref = task?.references?.[idx];
        if (!ref?.relPath) {
          sendError(req, res, 404, "任务参考图不存在");
          return;
        }
        const abs = storage.resolveRefPath(ref.relPath);
        streamFile(req, res, abs, {
          contentType: ref.mime || mimeFromExtension(ref.relPath),
          cacheControl: "private, max-age=86400",
          isUserMedia: true,
        });
        return;
      }

      // ---- Multiplexed SSE ----
      if (pathname === "/api/events" && method === "GET") {
        if (!queue.canAcceptSse()) {
          sendError(req, res, 429, "实时流连接数过多", "TOO_MANY_CONNECTIONS");
          return;
        }
        setCommonHeaders(req, res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();
        const unsubscribe = queue.subscribe(res);
        res.once("close", unsubscribe);
        res.once("error", unsubscribe);
        req.once("aborted", unsubscribe);
        return;
      }

      // ---- Prompt Assistant ----
      if (pathname === "/api/prompt-assistant/text-to-prompt" && method === "POST") {
        const body = await readJsonBody(req);
        const { signal, cleanup } = createRequestAbortSignal(req, res);
        try {
          const result = await promptAssistant.textToPrompt(body, signal);
          sendJson(req, res, 200, { ok: true, ...result });
        } finally {
          cleanup();
        }
        return;
      }
      if (pathname === "/api/prompt-assistant/image-to-prompt" && method === "POST") {
        const body = await readJsonBody(req);
        const { signal, cleanup } = createRequestAbortSignal(req, res);
        try {
          const result = await promptAssistant.imageToPrompt(body, signal);
          sendJson(req, res, 200, { ok: true, ...result });
        } finally {
          cleanup();
        }
        return;
      }
      if (pathname === "/api/prompt-assistant/inspiration/ideas" && method === "POST") {
        const body = await readJsonBody(req);
        const { signal, cleanup } = createRequestAbortSignal(req, res);
        try {
          const result = await promptAssistant.inspirationIdeas(body, signal);
          sendJson(req, res, 200, { ok: true, ...result });
        } finally {
          cleanup();
        }
        return;
      }
      if (pathname === "/api/prompt-assistant/inspiration/expand" && method === "POST") {
        const body = await readJsonBody(req);
        const { signal, cleanup } = createRequestAbortSignal(req, res);
        try {
          const result = await promptAssistant.expandIdea(body, signal);
          sendJson(req, res, 200, { ok: true, ...result });
        } finally {
          cleanup();
        }
        return;
      }
      if (pathname === "/api/prompt-assistant/sessions" && method === "GET") {
        sendJson(req, res, 200, { ok: true, sessions: db.listPromptSessions(50) });
        return;
      }
      m = pathname.match(/^\/api\/prompt-assistant\/sessions\/([^/]+)$/);
      if (m && method === "GET") {
        const session = db.getPromptSession(decodeURIComponent(m[1]));
        if (!session) {
          sendError(req, res, 404, "会话不存在");
          return;
        }
        sendJson(req, res, 200, { ok: true, session });
        return;
      }
      if (m && method === "DELETE") {
        db.deletePromptSession(decodeURIComponent(m[1]));
        sendJson(req, res, 200, { ok: true });
        return;
      }
      m = pathname.match(/^\/api\/prompt-assistant\/sessions\/([^/]+)\/refine$/);
      if (m && method === "POST") {
        const body = await readJsonBody(req);
        const { signal, cleanup } = createRequestAbortSignal(req, res);
        try {
          const result = await promptAssistant.refineSession(decodeURIComponent(m[1]), body, signal);
          sendJson(req, res, 200, { ok: true, ...result });
        } finally {
          cleanup();
        }
        return;
      }
      if (pathname === "/api/prompt-assistant/history" && method === "GET") {
        sendJson(req, res, 200, { ok: true, history: db.listPromptHistory(50) });
        return;
      }
      m = pathname.match(/^\/api\/prompt-assistant\/history\/([^/]+)$/);
      if (m && method === "DELETE") {
        db.deletePromptHistory(decodeURIComponent(m[1]));
        sendJson(req, res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendError(req, res, 404, "API 路由不存在", "NOT_FOUND");
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendError(req, res, 405, "Method Not Allowed", "METHOD_NOT_ALLOWED");
        return;
      }

      serveStaticFile(req, res, publicDir, pathname);
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        if (!res.destroyed) res.destroy();
        return;
      }
      const status = Number(err?.status) || (err?.code === "ENOENT" ? 404 : 400);
      const message =
        err?.code === "ENOENT"
          ? "请求的资源文件不存在"
          : err instanceof Error
            ? err.message
            : String(err);
      sendError(req, res, status, message);
    }
  };
}
