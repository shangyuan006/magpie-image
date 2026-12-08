import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkbenchServer, DEFAULT_PORT, parsePort } from "./core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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
