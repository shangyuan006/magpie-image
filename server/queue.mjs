import crypto from "node:crypto";
import fs from "node:fs";
import { MAX_REFERENCE_IMAGES } from "./storage.mjs";

const MAX_ACTIVE_TASKS = 2;
const MAX_TOTAL_COUNT = 12;
const MAX_PER_TASK_CONCURRENCY = 4;
const MAX_SSE_CLIENTS = 32;
const SNAPSHOT_LIMIT = 40;
const DEFAULT_IMAGE_TIMEOUT_MS = 10 * 60 * 1000;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeExtra(extra) {
  if (!extra) return {};
  if (typeof extra === "string") {
    const trimmed = extra.trim();
    if (!trimmed) return {};
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("高级扩展参数必须是 JSON 对象");
    }
    return parsed;
  }
  if (typeof extra === "object" && !Array.isArray(extra)) {
    return extra;
  }
  throw new Error("高级扩展参数必须是 JSON 对象");
}

export function createTaskQueue({ db, storage, magpie, imageTimeoutMs = DEFAULT_IMAGE_TIMEOUT_MS }) {
  const activeControllers = new Map();
  const activeRunPromises = new Set();
  const deletedTaskIds = new Set();
  const cancelledTaskIds = new Set();
  const sseClients = new Set();
  let runningTaskCount = 0;
  let seq = 0;
  let pumping = false;
  let closed = false;

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  function broadcast(eventName, payload) {
    seq += 1;
    const frame = `id: ${seq}\nevent: ${eventName}\ndata: ${JSON.stringify({ seq, ...payload })}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function snapshotPayload() {
    const page = db.listTasksPage({ limit: SNAPSHOT_LIMIT });
    return {
      seq,
      tasks: page.tasks,
      hasMore: page.hasMore,
      stats: db.getStats(),
    };
  }

  function buildGatewaySize(params) {
    const custom = String(params.customSize || "").trim();
    if (custom) return custom;
    const ratio = String(params.ratio || "auto").trim();
    return ratio === "auto" ? "" : ratio;
  }

  function isGone(taskId) {
    return closed || db.isClosed() || deletedTaskIds.has(taskId) || !db.taskExists(taskId);
  }

  async function executeSingleImage(task, index, inputImages, taskSignal) {
    if (isGone(task.id) || taskSignal.aborted) {
      return { ok: false, skipped: true };
    }
    const started = Date.now();
    db.upsertTaskResult(task.id, {
      index,
      ok: false,
      status: "running",
      createdAt: task.createdAt,
    });
    const runningSnap = db.getTask(task.id);
    if (runningSnap) {
      broadcast("task:update", { task: runningSnap, stats: db.getStats() });
    }

    const reqController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => reqController.abort();
    taskSignal.addEventListener("abort", onParentAbort, { once: true });
    const timeoutId = setTimeout(() => {
      timedOut = true;
      reqController.abort();
    }, imageTimeoutMs);
    if (typeof timeoutId.unref === "function") timeoutId.unref();

    try {
      const img = await magpie.generateImage(
        {
          mode: task.mode,
          model: task.model,
          prompt: task.prompt,
          size: buildGatewaySize(task.params),
          resolution: task.params.resolution || "auto",
          quality: task.params.quality || "auto",
          background: task.params.background || "auto",
          outputFormat: task.params.outputFormat || "auto",
          extra: task.params.extra || {},
          inputImages,
        },
        reqController.signal,
      );

      // Re-check before writing to disk so deleted/cancelled tasks never leave orphan files.
      if (isGone(task.id) || taskSignal.aborted) {
        return { ok: false, skipped: true };
      }

      const saved = storage.saveOutputImage(task.id, index, img.bytes, img.mime);
      if (isGone(task.id)) {
        storage.deleteOutputFiles([saved.relPath]);
        return { ok: false, skipped: true };
      }

      const result = {
        index,
        ok: true,
        status: "succeeded",
        relPath: saved.relPath,
        fileName: saved.fileName,
        mime: saved.mime,
        bytes: saved.bytes,
        revisedPrompt: img.revisedPrompt || "",
        actualSize: img.actualSize || "",
        actualQuality: img.actualQuality || "",
        outputFormat: img.outputFormat || "",
        error: "",
        elapsedMs: Date.now() - started,
      };
      const updated = db.upsertTaskResult(task.id, result);
      if (!updated) {
        storage.deleteOutputFiles([saved.relPath]);
        return { ok: false, skipped: true };
      }
      return { ok: true, task: updated, result };
    } catch (err) {
      if (isGone(task.id)) return { ok: false, skipped: true };
      const isCancelled = taskSignal.aborted && !timedOut;
      const message = isCancelled
        ? "任务已取消"
        : timedOut
          ? "单张图片生成超时"
          : err instanceof Error
            ? err.message
            : String(err);
      const result = {
        index,
        ok: false,
        status: isCancelled ? "cancelled" : "failed",
        error: message,
        elapsedMs: Date.now() - started,
      };
      const updated = db.upsertTaskResult(task.id, result);
      return { ok: false, task: updated, result };
    } finally {
      clearTimeout(timeoutId);
      taskSignal.removeEventListener("abort", onParentAbort);
    }
  }

  async function runTask(task) {
    const controller = new AbortController();
    activeControllers.set(task.id, controller);

    try {
      const inputImages = await Promise.all(
        (task.references || []).map(async (ref) => {
          const absPath = storage.resolveRefPath(ref.relPath);
          const bytes = await fs.promises.readFile(absPath);
          return {
            originalName: ref.originalName,
            mime: ref.mime,
            absPath,
            bytes,
          };
        }),
      );

      if (isGone(task.id)) return;
      db.updateTask(task.id, { stage: "generating", progress: 12 });
      const startedTask = db.getTask(task.id);
      if (startedTask) {
        broadcast("task:update", { task: startedTask, stats: db.getStats() });
      }

      const concurrency = clampInt(task.concurrency, 1, MAX_PER_TASK_CONCURRENCY, 2);
      let cursor = 0;
      let doneCount = 0;
      let okCount = 0;

      const workers = Array.from({ length: Math.min(concurrency, task.count) }, async () => {
        while (true) {
          if (controller.signal.aborted || isGone(task.id)) return;
          const idx = cursor;
          cursor += 1;
          if (idx >= task.count) return;
          const outcome = await executeSingleImage(task, idx, inputImages, controller.signal);
          if (outcome.skipped || isGone(task.id) || cancelledTaskIds.has(task.id)) continue;
          doneCount += 1;
          if (outcome.ok) okCount += 1;
          const progress = Math.min(98, Math.max(15, Math.round((doneCount / task.count) * 95)));
          const latest = db.updateTask(task.id, { progress });
          if (latest && !cancelledTaskIds.has(task.id)) {
            broadcast("task:result", { task: latest, result: outcome.result, stats: db.getStats() });
          }
        }
      });

      await Promise.allSettled(workers);

      if (isGone(task.id)) return;
      const current = db.getTask(task.id);
      if (!current) return;

      const finishedAt = new Date().toISOString();
      if (controller.signal.aborted || cancelledTaskIds.has(task.id) || current.status === "cancelled") {
        db.cancelPendingResults(task.id, "任务已取消");
        const finalTask = db.updateTask(task.id, {
          status: "cancelled",
          stage: "cancelled",
          progress: 100,
          finishedAt,
        });
        if (finalTask) {
          broadcast("task:done", { task: finalTask, stats: db.getStats() });
        }
        return;
      }

      let finalStatus = "failed";
      let finalError = "";
      if (okCount === task.count) {
        finalStatus = "succeeded";
      } else if (okCount > 0) {
        finalStatus = "partial_failed";
        finalError = `共 ${task.count} 张，成功 ${okCount} 张，失败 ${task.count - okCount} 张`;
      } else {
        finalStatus = "failed";
        const firstErr = current.results.find((r) => r.error)?.error || "全部图片生成失败";
        finalError = firstErr;
      }

      const finalTask = db.updateTask(task.id, {
        status: finalStatus,
        stage: finalStatus,
        progress: 100,
        error: finalError,
        finishedAt,
      });
      if (finalTask) {
        broadcast("task:done", { task: finalTask, stats: db.getStats() });
      }
    } catch (err) {
      if (isGone(task.id) || cancelledTaskIds.has(task.id)) return;
      const msg = err instanceof Error ? err.message : String(err);
      const finalTask = db.updateTask(task.id, {
        status: "failed",
        stage: "failed",
        progress: 100,
        error: msg,
        finishedAt: new Date().toISOString(),
      });
      if (finalTask) {
        broadcast("task:done", { task: finalTask, stats: db.getStats() });
      }
    } finally {
      activeControllers.delete(task.id);
      cancelledTaskIds.delete(task.id);
      deletedTaskIds.delete(task.id);
      runningTaskCount = Math.max(0, runningTaskCount - 1);
      pump();
    }
  }

  function pump() {
    if (closed || db.isClosed() || pumping) return;
    pumping = true;
    try {
      while (!closed && !db.isClosed() && runningTaskCount < MAX_ACTIVE_TASKS) {
        const nextTask = db.claimNextQueuedTask();
        if (!nextTask) break;
        runningTaskCount += 1;
        broadcast("task:update", { task: nextTask, stats: db.getStats() });
        const p = runTask(nextTask).finally(() => activeRunPromises.delete(p));
        activeRunPromises.add(p);
      }
    } finally {
      pumping = false;
    }
  }

  function createTaskInternal(input, internalReferences = []) {
    const prompt = String(input.prompt || "").trim();
    const extra = normalizeExtra(input.extra ?? input.extraJson);
    const uploadIds = Array.isArray(input.uploadIds) ? input.uploadIds.filter(Boolean) : [];
    const hasRefs = uploadIds.length > 0 || internalReferences.length > 0;
    const mode = input.mode === "image-to-image" || hasRefs ? "image-to-image" : "text-to-image";

    if (!prompt && !(extra.layer_decomposition && hasRefs)) {
      throw new Error("请输入提示词");
    }
    if (mode === "image-to-image" && !hasRefs) {
      throw new Error("图生图模式请至少上传或选择 1 张参考图");
    }
    const totalRefs = internalReferences.length || uploadIds.length;
    if (totalRefs > MAX_REFERENCE_IMAGES) {
      throw new Error(`最多支持 ${MAX_REFERENCE_IMAGES} 张参考图`);
    }

    const id = `task_${Date.now()}_${crypto.randomBytes(5).toString("hex")}`;
    let references = [];
    if (mode === "image-to-image") {
      let sources = [];
      if (internalReferences.length > 0) {
        sources = internalReferences.map((ref) => ({
          uploadId: ref.uploadId || "",
          originalName: ref.originalName,
          mime: ref.mime,
          absPath: storage.resolveRefPath(ref.relPath),
        }));
      } else {
        sources = uploadIds.map((uid) => {
          const up = db.getUpload(uid);
          if (!up) throw new Error(`参考图不存在：${uid}`);
          return {
            uploadId: up.id,
            originalName: up.originalName,
            mime: up.mime,
            absPath: storage.resolveUploadPath(up.fileName),
          };
        });
      }
      references = storage.snapshotReferences(id, sources);
    }

    const customSize = String(input.customSize || "")
      .trim()
      .replace(/[*×X]/g, "x")
      .replace(/\s+/g, "");
    if (customSize && !/^\d{2,5}x\d{2,5}$/i.test(customSize)) {
      throw new Error("自定义尺寸格式应为 宽x高，例如 1536x1024");
    }

    const count = clampInt(input.count, 1, MAX_TOTAL_COUNT, 1);
    const concurrency = clampInt(input.concurrency, 1, Math.min(MAX_PER_TASK_CONCURRENCY, count), Math.min(2, count));
    const now = new Date().toISOString();

    const task = db.createTask({
      id,
      mode,
      model: String(input.model || "").trim(),
      prompt,
      params: {
        ratio: String(input.ratio || "auto").trim() || "auto",
        resolution: customSize ? "auto" : String(input.resolution || "auto").trim() || "auto",
        customSize,
        quality: String(input.quality || "auto").trim() || "auto",
        background: String(input.background || "auto").trim() || "auto",
        outputFormat: String(input.outputFormat || "auto").trim() || "auto",
        extra,
      },
      references,
      count,
      concurrency,
      status: "queued",
      stage: "queued",
      progress: 0,
      favorite: false,
      error: "",
      createdAt: now,
      updatedAt: now,
    });

    broadcast("task:update", { task, stats: db.getStats() });
    pump();
    return task;
  }

  return {
    recoverOnBoot() {
      const count = db.markInterruptedOnBoot();
      if (count > 0) {
        broadcast("snapshot", snapshotPayload());
      }
      return count;
    },

    canAcceptSse() {
      return sseClients.size < MAX_SSE_CLIENTS;
    },

    subscribe(res) {
      const frame = `id: ${seq}\nevent: snapshot\ndata: ${JSON.stringify(snapshotPayload())}\n\n`;
      try {
        res.write(frame);
      } catch {
        return () => {};
      }
      sseClients.add(res);
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        sseClients.delete(res);
      };
    },

    // Public task creation ignores any external `references` field to prevent forged paths.
    createTask(input) {
      return createTaskInternal(input, []);
    },

    retryTask(id, { failedOnly = false } = {}) {
      const old = db.getTask(id);
      if (!old) {
        const err = new Error("任务不存在");
        err.status = 404;
        throw err;
      }
      let nextCount = old.count;
      let nextConcurrency = old.concurrency;
      if (failedOnly) {
        const failedCount = (old.results || []).filter((r) => !r.ok).length;
        if (failedCount <= 0) {
          const err = new Error("该任务没有需要补跑的失败图片");
          err.status = 400;
          throw err;
        }
        nextCount = failedCount;
        nextConcurrency = Math.min(old.concurrency || 2, failedCount);
      }
      return createTaskInternal(
        {
          mode: old.mode,
          model: old.model,
          prompt: old.prompt,
          ratio: old.params?.ratio,
          resolution: old.params?.resolution,
          customSize: old.params?.customSize,
          quality: old.params?.quality,
          background: old.params?.background,
          outputFormat: old.params?.outputFormat,
          extra: old.params?.extra,
          count: nextCount,
          concurrency: nextConcurrency,
        },
        old.references || [],
      );
    },

    cancelTask(id) {
      const existing = db.getTask(id);
      if (!existing) {
        const err = new Error("任务不存在");
        err.status = 404;
        throw err;
      }
      const ctrl = activeControllers.get(id);
      if (ctrl) {
        cancelledTaskIds.add(id);
        ctrl.abort();
        // runTask will finalize task_results and emit a single task:done
        const updated = db.updateTask(id, { status: "cancelled", stage: "cancelled" });
        return updated || existing;
      }
      if (existing.status === "queued" || existing.status === "running") {
        db.cancelPendingResults(id, "任务已取消");
        const updated = db.updateTask(id, {
          status: "cancelled",
          stage: "cancelled",
          progress: 100,
          finishedAt: new Date().toISOString(),
        });
        if (updated) {
          broadcast("task:done", { task: updated, stats: db.getStats() });
        }
        return updated || existing;
      }
      return existing;
    },

    toggleFavorite(id, favorite) {
      const existing = db.getTask(id);
      if (!existing) {
        const err = new Error("任务不存在");
        err.status = 404;
        throw err;
      }
      const updated = db.updateTask(id, { favorite: Boolean(favorite) });
      if (updated) {
        broadcast("task:update", { task: updated, stats: db.getStats() });
      }
      return updated || existing;
    },

    deleteTask(id) {
      deletedTaskIds.add(id);
      const ctrl = activeControllers.get(id);
      if (ctrl) ctrl.abort();
      const deleted = db.deleteTask(id);
      if (!deleted) {
        deletedTaskIds.delete(id);
        const err = new Error("任务不存在");
        err.status = 404;
        throw err;
      }
      storage.deleteOutputFiles(deleted.results.map((r) => r.relPath));
      storage.deleteTaskReferences(id);
      broadcast("task:delete", { id, stats: db.getStats() });
      if (!ctrl) deletedTaskIds.delete(id);
      return deleted;
    },

    deleteTasks(ids) {
      const uniqueIds = Array.from(
        new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean)),
      ).slice(0, 200);
      let deletedCount = 0;
      for (const id of uniqueIds) {
        deletedTaskIds.add(id);
        const ctrl = activeControllers.get(id);
        if (ctrl) ctrl.abort();
        const deleted = db.deleteTask(id);
        if (deleted) {
          storage.deleteOutputFiles(deleted.results.map((r) => r.relPath));
          storage.deleteTaskReferences(id);
          deletedCount += 1;
        }
        if (!ctrl) deletedTaskIds.delete(id);
      }
      const stats = db.getStats();
      if (deletedCount > 0) {
        broadcast("snapshot", snapshotPayload());
      }
      return { deletedCount, stats };
    },

    cleanupFailedTasks() {
      const ids = db.listFailedTaskIds();
      return this.deleteTasks(ids);
    },

    async close() {
      closed = true;
      clearInterval(heartbeatTimer);
      for (const ctrl of activeControllers.values()) {
        ctrl.abort();
      }
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      if (activeRunPromises.size > 0) {
        await Promise.race([
          Promise.allSettled(Array.from(activeRunPromises)),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      }
      activeControllers.clear();
    },
  };
}
