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
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const DEFAULT_PORT = 3488;

function parsePort(value, fallback = DEFAULT_PORT) {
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
  let optionPollTimer = null;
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
    return normalizeGatewayBaseUrl(
      optUrl || gatewayUrl || process.env.MAGPIE_GATEWAY_URL || process.env.MAGPIE_ADDR || "http://127.0.0.1:3425",
    );
  };

  const getGatewayKey = () => {
    const optKey = readOption("gatewayKey");
    return String(optKey || gatewayKey || process.env.MAGPIE_GATEWAY_KEY || "").trim();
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

  queue.recoverOnBoot();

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

  function startListeningWithBackoff(targetPort, attempt = 0, gen = ++bindGen) {
    if (closed || gen !== bindGen) return;
    clearTimeout(retryTimer);
    desiredPort = safeTargetPort(targetPort);

    bindOnce(desiredPort)
      .then(async ({ srv, boundPort }) => {
        if (closed || gen !== bindGen) {
          await closeHttpServer(srv);
          return;
        }
        const prev = server;
        server = srv;
        currentPort = boundPort;
        if (prev && prev !== srv) {
          await closeHttpServer(prev);
        }
      })
      .catch((err) => {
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
      return boundPort;
    },

    startInBackground(initialPort = currentPort) {
      startListeningWithBackoff(initialPort, 0);
      if (typeof getOption === "function") {
        optionPollTimer = setInterval(() => {
          if (closed) return;
          const optPort = readOption("port");
          if (optPort === undefined || optPort === null || optPort === "") return;
          const next = safeTargetPort(optPort);
          if (next !== desiredPort) {
            startListeningWithBackoff(next, 0);
          }
        }, 3000);
        if (typeof optionPollTimer.unref === "function") optionPollTimer.unref();
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      bindGen += 1;
      clearTimeout(retryTimer);
      clearInterval(optionPollTimer);
      await queue.close();
      await closeHttpServer(server);
      server = null;
      db.close();
    },
  };
}

let activeInstance = null;
let activeCleanup = null;
let bootChain = Promise.resolve();

// Magpie OpenCode-compatible plugin entrypoint (called by magpie/internal/plugin/host.js:1750).
// Must never block loadWait (20s): queues serialized background boot and returns immediately.
export default async function magpieImageWorkbenchPlugin(input, options = {}) {
  const baseDir = input?.directory || path.join(os.homedir(), ".config", "magpie");
  const dataDir = path.join(baseDir, "image-workbench");
  const initialPort = parsePort(options?.port ?? input?.magpie?.option?.("port"), DEFAULT_PORT);

  const log = (level, message) => {
    input?.client?.app?.log?.({ level, service: "magpie-image-workbench", message });
  };

  bootChain = bootChain.then(async () => {
    try {
      if (activeCleanup) {
        activeCleanup();
        activeCleanup = null;
      }
      if (activeInstance) {
        await activeInstance.close().catch(() => {});
        activeInstance = null;
      }
      const instance = await createWorkbenchServer({
        dataDir,
        port: initialPort,
        onLog: log,
        getOption: (key) => {
          const live = input?.magpie?.option?.(key);
          return live !== undefined ? live : options?.[key];
        },
      });
      activeInstance = instance;
      instance.startInBackground(initialPort);

      const shutdown = () => {
        if (activeInstance === instance) {
          activeInstance = null;
          if (activeCleanup) {
            activeCleanup();
            activeCleanup = null;
          }
          void instance.close();
        }
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      process.once("beforeExit", shutdown);
      activeCleanup = () => {
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
        process.off("beforeExit", shutdown);
      };
    } catch (err) {
      log("error", err instanceof Error ? err.message : String(err));
    }
  });

  return {};
}

// Standalone CLI mode: `node server/index.mjs`
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const port = parsePort(process.env.MAGPIE_IMAGE_PORT, DEFAULT_PORT);
  const dataDir = process.env.MAGPIE_IMAGE_DATA_DIR || path.resolve(__dirname, "..", ".data");
  const envToken = String(process.env.MAGPIE_IMAGE_TOKEN || "").trim();
  const allowUnauth = process.env.MAGPIE_IMAGE_ALLOW_NO_AUTH === "1" || !envToken;
  createWorkbenchServer({ dataDir, port, token: envToken, allowUnauthenticated: allowUnauth })
    .then(async (srv) => {
      const bound = await srv.listen(port);
      console.log(
        `[magpie-image-workbench] listening on http://127.0.0.1:${bound} (gateway: ${srv.magpie.getBaseUrl()})`,
      );
      const stop = async () => {
        await srv.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((err) => {
      console.error("[magpie-image-workbench] failed to start:", err);
      process.exit(1);
    });
}
