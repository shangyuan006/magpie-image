import fs from "node:fs";
import path from "node:path";

async function loadSqliteDriver() {
  if (typeof globalThis.Bun !== "undefined") {
    const mod = await import("bun:sqlite");
    return {
      kind: "bun",
      open(filePath) {
        const raw = new mod.Database(filePath, { create: true });
        return {
          exec(sql) {
            raw.exec(sql);
          },
          get(sql, ...params) {
            const stmt = raw.prepare(sql);
            try {
              return stmt.get(...params) ?? null;
            } finally {
              stmt.finalize?.();
            }
          },
          all(sql, ...params) {
            const stmt = raw.prepare(sql);
            try {
              return stmt.all(...params);
            } finally {
              stmt.finalize?.();
            }
          },
          run(sql, ...params) {
            const stmt = raw.prepare(sql);
            try {
              const out = stmt.run(...params);
              if (out && typeof out.changes === "number") return out;
              const row = raw.query("SELECT changes() AS c").get();
              return { changes: Number(row?.c || 0) };
            } finally {
              stmt.finalize?.();
            }
          },
          close() {
            raw.close();
          },
        };
      },
    };
  }
  const mod = await import("node:sqlite");
  return {
    kind: "node",
    open(filePath) {
      const raw = new mod.DatabaseSync(filePath);
      return {
        exec(sql) {
          raw.exec(sql);
        },
        get(sql, ...params) {
          return raw.prepare(sql).get(...params) ?? null;
        },
        all(sql, ...params) {
          return raw.prepare(sql).all(...params);
        },
        run(sql, ...params) {
          return raw.prepare(sql).run(...params);
        },
        close() {
          raw.close();
        },
      };
    },
  };
}

const SCHEMA_STATEMENTS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA busy_timeout = 5000",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA foreign_keys = ON",
  `CREATE TABLE IF NOT EXISTS kv_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    original_name TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt TEXT NOT NULL,
    params_json TEXT NOT NULL,
    references_json TEXT NOT NULL DEFAULT '[]',
    count INTEGER NOT NULL,
    concurrency INTEGER NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    favorite INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT '',
    finished_at TEXT NOT NULL DEFAULT ''
  )`,
  "CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)",
  `CREATE TABLE IF NOT EXISTS task_results (
    task_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    ok INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    rel_path TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    bytes INTEGER NOT NULL DEFAULT 0,
    revised_prompt TEXT NOT NULL DEFAULT '',
    actual_size TEXT NOT NULL DEFAULT '',
    actual_quality TEXT NOT NULL DEFAULT '',
    output_format TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, idx),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS prompt_sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    versions_json TEXT NOT NULL DEFAULT '[]',
    messages_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_prompt_sessions_updated ON prompt_sessions(updated_at DESC)",
  `CREATE TABLE IF NOT EXISTS prompt_history (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    input_text TEXT NOT NULL,
    output_prompt TEXT NOT NULL,
    model TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_prompt_history_created ON prompt_history(created_at DESC)",
];

export const DEFAULT_PREFERENCES = {
  imageModel: "",
  promptModel: "",
  visionModel: "",
  ratio: "auto",
  resolution: "auto",
  customSize: "",
  quality: "auto",
  background: "auto",
  outputFormat: "auto",
  count: 1,
  concurrency: 2,
  extraJson: "",
};

const PREFERENCE_KEYS = new Set(Object.keys(DEFAULT_PREFERENCES));

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export async function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "workbench.sqlite");
  const driver = await loadSqliteDriver();
  const conn = driver.open(dbPath);
  for (const stmt of SCHEMA_STATEMENTS) {
    conn.exec(stmt);
  }
  let closed = false;

  function withTx(fn) {
    conn.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      conn.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  function hydrateTask(row, resultsMap) {
    if (!row) return null;
    const results = resultsMap
      ? resultsMap.get(row.id) || []
      : conn
          .all("SELECT * FROM task_results WHERE task_id = ? ORDER BY idx ASC", row.id)
          .map(hydrateResult);
    return {
      id: row.id,
      mode: row.mode,
      model: row.model,
      prompt: row.prompt,
      params: safeJsonParse(row.params_json, {}),
      references: safeJsonParse(row.references_json, []),
      count: row.count,
      concurrency: row.concurrency,
      status: row.status,
      stage: row.stage,
      progress: row.progress,
      favorite: Boolean(row.favorite),
      error: row.error || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at || "",
      finishedAt: row.finished_at || "",
      results,
    };
  }

  function hydrateResult(r) {
    return {
      taskId: r.task_id,
      index: r.idx,
      ok: Boolean(r.ok),
      status: r.status,
      relPath: r.rel_path || "",
      fileName: r.file_name || "",
      mime: r.mime || "",
      bytes: r.bytes || 0,
      imageUrl: r.ok && r.rel_path ? `api/tasks/${encodeURIComponent(r.task_id)}/images/${r.idx}` : "",
      revisedPrompt: r.revised_prompt || "",
      actualSize: r.actual_size || "",
      actualQuality: r.actual_quality || "",
      outputFormat: r.output_format || "",
      error: r.error || "",
      elapsedMs: r.elapsed_ms || 0,
      createdAt: r.created_at,
    };
  }

  return {
    driver: driver.kind,
    dbPath,

    isClosed() {
      return closed;
    },

    close() {
      if (closed) return;
      closed = true;
      conn.close();
    },

    getPreferences() {
      if (closed) return { ...DEFAULT_PREFERENCES };
      const row = conn.get("SELECT value_json FROM kv_settings WHERE key = ?", "preferences");
      if (!row) return { ...DEFAULT_PREFERENCES };
      return { ...DEFAULT_PREFERENCES, ...safeJsonParse(row.value_json, {}) };
    },

    savePreferences(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error("偏好配置必须是 JSON 对象");
      }
      const clean = {};
      for (const [k, v] of Object.entries(patch)) {
        if (!PREFERENCE_KEYS.has(k)) continue;
        if (k === "count") {
          const n = Number(v);
          if (Number.isFinite(n)) clean[k] = Math.max(1, Math.min(12, Math.floor(n)));
        } else if (k === "concurrency") {
          const n = Number(v);
          if (Number.isFinite(n)) clean[k] = Math.max(1, Math.min(4, Math.floor(n)));
        } else if (typeof v === "string") {
          clean[k] = v.slice(0, 4096);
        }
      }
      const next = { ...this.getPreferences(), ...clean };
      const now = new Date().toISOString();
      conn.run(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        "preferences",
        JSON.stringify(next),
        now,
      );
      return next;
    },

    listPresets() {
      return conn.all("SELECT * FROM presets ORDER BY updated_at DESC").map((r) => ({
        id: r.id,
        name: r.name,
        config: safeJsonParse(r.config_json, {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    },

    savePreset(preset) {
      const now = new Date().toISOString();
      conn.run(
        `INSERT INTO presets (id, name, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, config_json = excluded.config_json, updated_at = excluded.updated_at`,
        preset.id,
        preset.name,
        JSON.stringify(preset.config || {}),
        preset.createdAt || now,
        now,
      );
      return {
        id: preset.id,
        name: preset.name,
        config: preset.config || {},
        createdAt: preset.createdAt || now,
        updatedAt: now,
      };
    },

    deletePreset(id) {
      const res = conn.run("DELETE FROM presets WHERE id = ?", id);
      return Number(res?.changes || 0) > 0;
    },

    saveUpload(upload) {
      conn.run(
        `INSERT INTO uploads (id, original_name, file_name, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        upload.id,
        upload.originalName,
        upload.fileName,
        upload.mime,
        upload.size,
        upload.createdAt,
      );
      return this.getUpload(upload.id);
    },

    listUploads() {
      return conn.all("SELECT * FROM uploads ORDER BY created_at DESC").map((r) => ({
        id: r.id,
        originalName: r.original_name,
        fileName: r.file_name,
        mime: r.mime,
        size: r.size,
        imageUrl: `api/uploads/${encodeURIComponent(r.id)}/image`,
        createdAt: r.created_at,
      }));
    },

    getUpload(id) {
      const r = conn.get("SELECT * FROM uploads WHERE id = ?", id);
      if (!r) return null;
      return {
        id: r.id,
        originalName: r.original_name,
        fileName: r.file_name,
        mime: r.mime,
        size: r.size,
        imageUrl: `api/uploads/${encodeURIComponent(r.id)}/image`,
        createdAt: r.created_at,
      };
    },

    deleteUpload(id) {
      const existing = this.getUpload(id);
      if (!existing) return null;
      conn.run("DELETE FROM uploads WHERE id = ?", id);
      return existing;
    },

    createTask(task) {
      return withTx(() => {
        conn.run(
          `INSERT INTO tasks (
            id, mode, model, prompt, params_json, references_json,
            count, concurrency, status, stage, progress, favorite, error,
            created_at, updated_at, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          task.id,
          task.mode,
          task.model,
          task.prompt,
          JSON.stringify(task.params || {}),
          JSON.stringify(task.references || []),
          task.count,
          task.concurrency,
          task.status,
          task.stage,
          task.progress || 0,
          task.favorite ? 1 : 0,
          task.error || "",
          task.createdAt,
          task.updatedAt,
          task.startedAt || "",
          task.finishedAt || "",
        );
        for (let i = 0; i < task.count; i += 1) {
          conn.run(
            `INSERT INTO task_results (task_id, idx, ok, status, created_at)
             VALUES (?, ?, 0, 'queued', ?)`,
            task.id,
            i,
            task.createdAt,
          );
        }
        return this.getTask(task.id);
      });
    },

    taskExists(id) {
      if (closed) return false;
      return Boolean(conn.get("SELECT 1 AS ok FROM tasks WHERE id = ?", id));
    },

    getTask(id) {
      if (closed) return null;
      const row = conn.get("SELECT * FROM tasks WHERE id = ?", id);
      return hydrateTask(row, null);
    },

    listTasksPage({
      limit = 40,
      activeOnly = false,
      favoriteOnly = false,
      mode = "",
      model = "",
      q = "",
      beforeCreatedAt = "",
      beforeId = "",
    } = {}) {
      if (closed) return { tasks: [], hasMore: false };
      const clauses = [];
      const params = [];
      if (activeOnly) {
        clauses.push("status IN ('queued', 'running')");
      }
      if (favoriteOnly) {
        clauses.push("favorite = 1");
      }
      if (mode) {
        clauses.push("mode = ?");
        params.push(mode);
      }
      if (model) {
        clauses.push("model = ?");
        params.push(model);
      }
      if (q) {
        clauses.push("(prompt LIKE ? OR model LIKE ?)");
        const like = `%${q}%`;
        params.push(like, like);
      }
      if (beforeCreatedAt) {
        if (beforeId) {
          clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
          params.push(beforeCreatedAt, beforeCreatedAt, beforeId);
        } else {
          clauses.push("created_at < ?");
          params.push(beforeCreatedAt);
        }
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
      const rawRows = conn.all(
        `SELECT * FROM tasks ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
        ...params,
        safeLimit + 1,
      );
      const hasMore = rawRows.length > safeLimit;
      const rows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
      if (rows.length === 0) return { tasks: [], hasMore: false };
      const placeholders = rows.map(() => "?").join(",");
      const resultRows = conn.all(
        `SELECT * FROM task_results WHERE task_id IN (${placeholders}) ORDER BY idx ASC`,
        ...rows.map((r) => r.id),
      );
      const map = new Map();
      for (const rr of resultRows) {
        const list = map.get(rr.task_id) || [];
        list.push(hydrateResult(rr));
        map.set(rr.task_id, list);
      }
      return {
        tasks: rows.map((row) => hydrateTask(row, map)),
        hasMore,
      };
    },

    listTasks(opts = {}) {
      return this.listTasksPage({ limit: 60, ...opts }).tasks;
    },

    listTaskModels() {
      if (closed) return [];
      return conn
        .all("SELECT DISTINCT model FROM tasks WHERE model != '' ORDER BY model ASC")
        .map((r) => r.model);
    },

    listFailedTaskIds() {
      if (closed) return [];
      return conn
        .all("SELECT id FROM tasks WHERE status IN ('failed', 'cancelled', 'interrupted')")
        .map((r) => r.id);
    },

    claimNextQueuedTask() {
      if (closed) return null;
      return withTx(() => {
        const row = conn.get("SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1");
        if (!row) return null;
        const now = new Date().toISOString();
        const res = conn.run(
          `UPDATE tasks
           SET status = 'running', stage = 'preparing', progress = 5, started_at = ?, updated_at = ?
           WHERE id = ? AND status = 'queued'`,
          now,
          now,
          row.id,
        );
        if (!res || Number(res.changes || 0) === 0) return null;
        return this.getTask(row.id);
      });
    },

    updateTask(id, patch) {
      if (closed) return null;
      const existing = this.getTask(id);
      if (!existing) return null;
      const now = new Date().toISOString();
      const fields = {
        status: patch.status ?? existing.status,
        stage: patch.stage ?? existing.stage,
        progress: patch.progress ?? existing.progress,
        favorite: patch.favorite !== undefined ? (patch.favorite ? 1 : 0) : existing.favorite ? 1 : 0,
        error: patch.error ?? existing.error,
        startedAt: patch.startedAt ?? existing.startedAt,
        finishedAt: patch.finishedAt ?? existing.finishedAt,
        updatedAt: now,
      };
      conn.run(
        `UPDATE tasks
         SET status = ?, stage = ?, progress = ?, favorite = ?, error = ?,
             started_at = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`,
        fields.status,
        fields.stage,
        fields.progress,
        fields.favorite,
        fields.error,
        fields.startedAt,
        fields.finishedAt,
        fields.updatedAt,
        id,
      );
      return this.getTask(id);
    },

    cancelPendingResults(taskId, reason = "任务已取消") {
      if (closed) return null;
      conn.run(
        `UPDATE task_results
         SET status = 'cancelled', error = ?
         WHERE task_id = ? AND status IN ('queued', 'running')`,
        reason,
        taskId,
      );
      return this.getTask(taskId);
    },

    upsertTaskResult(taskId, result) {
      if (closed || !this.taskExists(taskId)) return null;
      const now = new Date().toISOString();
      conn.run(
        `INSERT INTO task_results (
          task_id, idx, ok, status, rel_path, file_name, mime, bytes,
          revised_prompt, actual_size, actual_quality, output_format, error, elapsed_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id, idx) DO UPDATE SET
          ok = excluded.ok,
          status = excluded.status,
          rel_path = excluded.rel_path,
          file_name = excluded.file_name,
          mime = excluded.mime,
          bytes = excluded.bytes,
          revised_prompt = excluded.revised_prompt,
          actual_size = excluded.actual_size,
          actual_quality = excluded.actual_quality,
          output_format = excluded.output_format,
          error = excluded.error,
          elapsed_ms = excluded.elapsed_ms`,
        taskId,
        result.index,
        result.ok ? 1 : 0,
        result.status,
        result.relPath || "",
        result.fileName || "",
        result.mime || "",
        result.bytes || 0,
        result.revisedPrompt || "",
        result.actualSize || "",
        result.actualQuality || "",
        result.outputFormat || "",
        result.error || "",
        result.elapsedMs || 0,
        result.createdAt || now,
      );
      return this.getTask(taskId);
    },

    deleteTask(id) {
      if (closed) return null;
      const existing = this.getTask(id);
      if (!existing) return null;
      conn.run("DELETE FROM tasks WHERE id = ?", id);
      return existing;
    },

    markInterruptedOnBoot() {
      if (closed) return 0;
      return withTx(() => {
        const rows = conn.all("SELECT id FROM tasks WHERE status IN ('queued', 'running')");
        if (rows.length === 0) return 0;
        const now = new Date().toISOString();
        const ids = rows.map((r) => r.id);
        const ph = ids.map(() => "?").join(",");
        conn.run(
          `UPDATE tasks
           SET status = 'interrupted', stage = 'interrupted', progress = 100,
               error = '服务重启导致任务中断，可一键重试',
               finished_at = ?, updated_at = ?
           WHERE id IN (${ph})`,
          now,
          now,
          ...ids,
        );
        conn.run(
          `UPDATE task_results
           SET status = 'interrupted', error = '服务重启中断'
           WHERE task_id IN (${ph}) AND status IN ('queued', 'running')`,
          ...ids,
        );
        return ids.length;
      });
    },

    getStats() {
      if (closed) {
        return { totalTasks: 0, runningTasks: 0, succeededTasks: 0, failedTasks: 0, totalImages: 0, models: [] };
      }
      const row = conn.get(`
        SELECT
          COUNT(*) AS total_tasks,
          SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS running_tasks,
          SUM(CASE WHEN status IN ('succeeded', 'partial_failed') THEN 1 ELSE 0 END) AS succeeded_tasks,
          SUM(CASE WHEN status IN ('failed', 'interrupted', 'cancelled') THEN 1 ELSE 0 END) AS failed_tasks
        FROM tasks
      `);
      const img = conn.get("SELECT COUNT(*) AS total_images FROM task_results WHERE ok = 1");
      return {
        totalTasks: Number(row?.total_tasks || 0),
        runningTasks: Number(row?.running_tasks || 0),
        succeededTasks: Number(row?.succeeded_tasks || 0),
        failedTasks: Number(row?.failed_tasks || 0),
        totalImages: Number(img?.total_images || 0),
        models: this.listTaskModels(),
      };
    },

    savePromptSession(session) {
      const now = new Date().toISOString();
      conn.run(
        `INSERT INTO prompt_sessions (id, kind, title, model, meta_json, versions_json, messages_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           model = excluded.model,
           meta_json = excluded.meta_json,
           versions_json = excluded.versions_json,
           messages_json = excluded.messages_json,
           updated_at = excluded.updated_at`,
        session.id,
        session.kind,
        session.title,
        session.model,
        JSON.stringify(session.meta || {}),
        JSON.stringify(session.versions || []),
        JSON.stringify(session.messages || []),
        session.createdAt || now,
        now,
      );
      return this.getPromptSession(session.id);
    },

    getPromptSession(id) {
      const r = conn.get("SELECT * FROM prompt_sessions WHERE id = ?", id);
      if (!r) return null;
      return {
        id: r.id,
        kind: r.kind,
        title: r.title,
        model: r.model,
        meta: safeJsonParse(r.meta_json, {}),
        versions: safeJsonParse(r.versions_json, []),
        messages: safeJsonParse(r.messages_json, []),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    },

    listPromptSessions(limit = 30) {
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      return conn
        .all("SELECT * FROM prompt_sessions ORDER BY updated_at DESC LIMIT ?", safeLimit)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          model: r.model,
          meta: safeJsonParse(r.meta_json, {}),
          versions: safeJsonParse(r.versions_json, []),
          messages: safeJsonParse(r.messages_json, []),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));
    },

    deletePromptSession(id) {
      const res = conn.run("DELETE FROM prompt_sessions WHERE id = ?", id);
      return Number(res?.changes || 0) > 0;
    },

    addPromptHistory(record) {
      conn.run(
        `INSERT INTO prompt_history (id, kind, input_text, output_prompt, model, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        record.id,
        record.kind,
        record.inputText,
        record.outputPrompt,
        record.model,
        JSON.stringify(record.meta || {}),
        record.createdAt,
      );
      return record;
    },

    listPromptHistory(limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return conn
        .all("SELECT * FROM prompt_history ORDER BY created_at DESC LIMIT ?", safeLimit)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          inputText: r.input_text,
          outputPrompt: r.output_prompt,
          model: r.model,
          meta: safeJsonParse(r.meta_json, {}),
          createdAt: r.created_at,
        }));
    },

    deletePromptHistory(id) {
      const res = conn.run("DELETE FROM prompt_history WHERE id = ?", id);
      return Number(res?.changes || 0) > 0;
    },
  };
}
