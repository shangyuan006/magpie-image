import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHttpHandler } from "./app.mjs";
import { openDatabase } from "./db.mjs";
import { createMagpieClient, extractPortFromUrl, normalizeGatewayBaseUrl } from "./magpie.mjs";
import { createPromptAssistant } from "./prompt-assistant.mjs";
import { createTaskQueue } from "./queue.mjs";
import { createStorage } from "./storage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, "..", "public");
export const DEFAULT_PORT = 3488;

export function parsePort(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") {
    return fallback;
  }
  const n = Number(value);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

export async function createWorkbenchServer({
  dataDir,
  publicDir = DEFAULT_PUBLIC_DIR,
  port = DEFAULT_PORT,
  gatewayUrl = "",
  gatewayKey = "",
  token = "",
  allowUnauthenticated = false,
  getOption = null,
  imageTimeoutMs,
  onLog = null,
} = {}) {
  const resolvedDataDir = dataDir || path.join(os.homedir(), ".magpie-image-workbench");
  const db = await openDatabase(resolvedDataDir);
  const storage = createStorage(resolvedDataDir);

  let currentPort = parsePort(port, DEFAULT_PORT);
  let desiredPort = currentPort;
  let server = null;
  let bindGen = 0;
  let retryTimer = null;
  let recoveredOnBind = false;
  let closed = false;

  const log = (level, message) => {
    try {
      onLog?.(level, message);
    } catch {
      // ignore logger errors
    }
  };

  const readOption = (key) => {
    try {
      return typeof getOption === "function" ? getOption(key) : undefined;
    } catch {
      return undefined;
    }
  };

  const getGatewayBaseUrl = () => {
    const optUrl = readOption("gatewayUrl");
    const chosen = typeof optUrl === "string" && optUrl.trim() ? optUrl.trim() : "";
    return normalizeGatewayBaseUrl(
      chosen || gatewayUrl || process.env.MAGPIE_GATEWAY_URL || process.env.MAGPIE_ADDR || "http://127.0.0.1:3425",
    );
  };

  const getGatewayKey = () => {
    const optKey = readOption("gatewayKey");
    const chosen = typeof optKey === "string" && optKey.trim() ? optKey.trim() : "";
    return String(chosen || gatewayKey || process.env.MAGPIE_GATEWAY_KEY || "").trim();
  };

  const getSessionToken = () => {
    const optTok = readOption("token");
    if (typeof optTok === "string" && optTok.trim()) return optTok.trim();
    return String(token || process.env.MAGPIE_IMAGE_TOKEN || "").trim();
  };

  const magpie = createMagpieClient({
    getBaseUrl: getGatewayBaseUrl,
    getGatewayKey,
  });

  const queue = createTaskQueue({
    db,
    storage,
    magpie,
    imageTimeoutMs,
  });

  const promptAssistant = createPromptAssistant({ db, storage, magpie });

  const handler = createHttpHandler({
    db,
    storage,
    magpie,
    queue,
    promptAssistant,
    publicDir,
    getToken: getSessionToken,
    allowUnauthenticated,
    getRuntimeInfo: () => ({
      port: currentPort,
      driver: db.driver,
    }),
  });

  function runBootRecoveryOnce() {
    if (recoveredOnBind || closed) return;
    recoveredOnBind = true;
    queue.recoverOnBoot();
  }

  function safeTargetPort(requested) {
    const p = parsePort(requested, DEFAULT_PORT);
    const gwPort = extractPortFromUrl(getGatewayBaseUrl());
    if (p === gwPort) {
      return p === 65535 ? 3488 : p + 1;
    }
    return p;
  }

  function closeHttpServer(srv) {
    return new Promise((resolve) => {
      if (!srv) return resolve();
      const timeout = setTimeout(resolve, 1000);
      if (typeof timeout.unref === "function") timeout.unref();
      try {
        srv.close(() => {
          clearTimeout(timeout);
          resolve();
        });
        srv.closeAllConnections?.();
      } catch {
        clearTimeout(timeout);
        resolve();
      }
    });
  }

  async function bindOnce(targetPort) {
    const srv = http.createServer(handler);
    srv.requestTimeout = 0;
    srv.headersTimeout = 60_000;
    srv.keepAliveTimeout = 65_000;

    return new Promise((resolve, reject) => {
      const onInitError = (err) => {
        srv.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener("error", onInitError);
        srv.on("error", (err) => {
          log("error", `http server error: ${err instanceof Error ? err.message : String(err)}`);
        });
        const addr = srv.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : targetPort;
        resolve({ srv, boundPort });
      };
      srv.once("error", onInitError);
      srv.once("listening", onListening);
      srv.listen(targetPort, "127.0.0.1");
    });
  }

  function startListeningWithBackoff(targetPort, attempt = 0, gen = ++bindGen, onFirstAttemptDone = null) {
    if (closed || gen !== bindGen) {
      onFirstAttemptDone?.(false);
      return;
    }
    clearTimeout(retryTimer);
    desiredPort = safeTargetPort(targetPort);

    bindOnce(desiredPort)
      .then(async ({ srv, boundPort }) => {
        if (closed || gen !== bindGen) {
          await closeHttpServer(srv);
          onFirstAttemptDone?.(false);
          return;
        }
        const prev = server;
        server = srv;
        currentPort = boundPort;
        runBootRecoveryOnce();
        onFirstAttemptDone?.(true);
        if (prev && prev !== srv) {
          await closeHttpServer(prev);
        }
      })
      .catch((err) => {
        onFirstAttemptDone?.(false);
        if (closed || gen !== bindGen) return;
        const delay = Math.min(5000, 250 * 2 ** Math.min(attempt, 5));
        if (err?.code === "EADDRINUSE") {
          retryTimer = setTimeout(() => startListeningWithBackoff(desiredPort, attempt + 1, gen), delay);
          if (typeof retryTimer.unref === "function") retryTimer.unref();
        } else {
          log("error", `failed to bind 127.0.0.1:${desiredPort}: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
  }

  return {
    db,
    storage,
    magpie,
    queue,
    promptAssistant,
    handler,

    getPort() {
      return currentPort;
    },

    async listen(targetPort = currentPort) {
      const p = targetPort === 0 ? 0 : safeTargetPort(targetPort);
      const { srv, boundPort } = await bindOnce(p);
      server = srv;
      currentPort = boundPort;
      desiredPort = boundPort;
      runBootRecoveryOnce();
      return boundPort;
    },

    startInBackground(initialPort = currentPort) {
      return new Promise((resolve) => {
        let settled = false;
        const done = (bound) => {
          if (settled) return;
          settled = true;
          resolve(Boolean(bound));
        };
        startListeningWithBackoff(initialPort, 0, ++bindGen, done);
      });
    },

    async close() {
      if (closed) return;
      closed = true;
      bindGen += 1;
      clearTimeout(retryTimer);
      await queue.close();
      await closeHttpServer(server);
      server = null;
      db.close();
    },
  };
}
