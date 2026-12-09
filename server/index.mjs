import os from "node:os";
import path from "node:path";
import { createWorkbenchServer, DEFAULT_PORT, parsePort } from "./core.mjs";

const INITIAL_BIND_WAIT_MS = 2500;

let activeInstance = null;
let activeCleanup = null;
let bootChain = Promise.resolve();

// Magpie OpenCode-compatible plugin entrypoint (called by magpie/internal/plugin/host.js).
// IMPORTANT: Keep ONLY a default export here — host.js invokes every exported function
// in alphabetical order. Awaits initial bind briefly (up to 2.5s, well under 20s loadWait)
// so first-open redirects do not flash Magpie's 502 retry screen, while still falling back
// to background backoff if an old host is retiring on the port.
export default async function magpieImageWorkbenchPlugin(input, options = {}) {
  const baseDir = input?.directory || path.join(os.homedir(), ".config", "magpie");
  const dataDir = path.join(baseDir, "image-workbench");
  const initialPort = parsePort(options?.port, DEFAULT_PORT);

  const log = (level, message) => {
    input?.client?.app?.log?.({ level, service: "magpie-image-workbench", message });
  };

  const currentBoot = (bootChain = bootChain.then(async () => {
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
        getOption: (key) => options?.[key],
      });
      activeInstance = instance;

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
      process.once("beforeExit", shutdown);
      activeCleanup = () => {
        process.off("beforeExit", shutdown);
      };

      await instance.startInBackground(initialPort);
    } catch (err) {
      log("error", err instanceof Error ? err.message : String(err));
    }
  }));

  let timer = null;
  try {
    await Promise.race([
      currentBoot,
      new Promise((resolve) => {
        timer = setTimeout(resolve, INITIAL_BIND_WAIT_MS);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  return {};
}
