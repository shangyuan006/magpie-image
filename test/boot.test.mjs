import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOOT_JS = fs.readFileSync(path.resolve(__dirname, "..", "page", "boot.js"), "utf8");

async function runBoot({ href, service, theme = { dark: true, wall: true, lang: "zh" }, optionsGet, optionsSet }) {
  const elements = {
    status: { textContent: "", style: {} },
    err: { textContent: "", style: {} },
    retry: { style: {}, onclick: null },
    spinner: { style: {} },
  };
  let replacedUrl = null;
  let reloaded = false;
  const parsed = new URL(href);
  const location = {
    href,
    search: parsed.search,
    replace(u) {
      replacedUrl = u;
    },
    reload() {
      reloaded = true;
    },
  };
  const windowObj = {
    magpie: {
      ready: Promise.resolve(theme),
      service,
      options: {
        get: optionsGet,
        set: optionsSet,
      },
    },
  };
  const context = {
    window: windowObj,
    document: { getElementById: (id) => elements[id] || null },
    location,
    URL,
    URLSearchParams,
    Uint8Array,
    Array,
    Number,
    Error,
    String,
    crypto: {
      getRandomValues(arr) {
        return crypto.webcrypto.getRandomValues(arr);
      },
    },
  };
  vm.runInNewContext(BOOT_JS, context);
  // Flush microtasks for async boot()
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  return { replacedUrl, reloaded, elements };
}

test("boot.js preserves ?_o= origin param and passes token, dark, wall, lang in hash", async () => {
  const res = await runBoot({
    href: "https://proxy.example/_magpie/plugin/abc/index.html?_o=https%3A%2F%2Fproxy.example",
    service: "https://proxy.example/_magpie/plugin/abc/_magpie/service/",
    theme: { dark: true, wall: true, lang: "zh" },
    optionsGet: async () => ({ token: "persisted-token-1234567890" }),
    optionsSet: async () => {
      throw new Error("should not call options.set when token exists");
    },
  });

  assert.equal(res.reloaded, false);
  assert.ok(res.replacedUrl, "should redirect to service URL");
  const u = new URL(res.replacedUrl);
  assert.equal(u.pathname, "/_magpie/plugin/abc/_magpie/service/");
  assert.equal(u.searchParams.get("_o"), "https://proxy.example");
  const hash = new URLSearchParams(u.hash.slice(1));
  assert.equal(hash.get("token"), "persisted-token-1234567890");
  assert.equal(hash.get("dark"), "1");
  assert.equal(hash.get("wall"), "1");
  assert.equal(hash.get("lang"), "zh");
});

test("boot.js calls location.reload() after persisting a new token so Magpie wakes pageHost", async () => {
  let savedOpts = null;
  const res = await runBoot({
    href: "https://proxy.example/_magpie/plugin/abc/index.html?_o=https%3A%2F%2Fproxy.example",
    service: "https://proxy.example/_magpie/plugin/abc/_magpie/service/",
    optionsGet: async () => ({}),
    optionsSet: async (opts) => {
      savedOpts = opts;
      return opts;
    },
  });

  assert.ok(savedOpts?.token && savedOpts.token.length >= 16);
  assert.equal(res.reloaded, true);
  assert.equal(res.replacedUrl, null);
});

test("boot.js fails closed with retry UI if options.set fails and no persisted token exists", async () => {
  const res = await runBoot({
    href: "https://proxy.example/_magpie/plugin/abc/index.html",
    service: "https://proxy.example/_magpie/plugin/abc/_magpie/service/",
    optionsGet: async () => ({}),
    optionsSet: async () => {
      throw new Error("HTTP 429 rate limited");
    },
  });

  assert.equal(res.reloaded, false);
  assert.equal(res.replacedUrl, null);
  assert.equal(res.elements.retry.style.display, "inline-block");
  assert.match(res.elements.err.textContent, /429/);
});
