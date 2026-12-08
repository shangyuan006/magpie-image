import os from "node:os";
import path from "node:path";
import { createWorkbenchServer, DEFAULT_PORT, parsePort } from "./core.mjs";

let activeInstance = null;
let activeCleanup = null;
let bootChain = Promise.resolve();

// Magpie OpenCode-compatible plugin entrypoint (called by magpie/internal/plugin/host.js).
// IMPORTANT: Keep ONLY a default export here — host.js invokes every exported function
// in alphabetical order. Must never block loadWait (20s): queues serialized background
// boot and returns immediately.
export default async function magpieImageWorkbenchPlugin(input, options = {}) {
  const baseDir = input?.directory || path.join(os.homedir(), ".config", "magpie");
  const dataDir = path.join(baseDir, "image-workbench");
  const initialPort = parsePort(options?.port, DEFAULT_PORT);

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
        getOption: (key) => options?.[key],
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
      process.once("beforeExit", shutdown);
      activeCleanup = () => {
        process.off("beforeExit", shutdown);
      };
    } catch (err) {
      log("error", err instanceof Error ? err.message : String(err));
    }
  });

  return {};
}
