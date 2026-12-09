import fs from "node:fs";
import path from "node:path";
import { detectImageMime, extensionFromMime } from "./storage.mjs";

const MAX_REMOTE_IMAGE_BYTES = 64 * 1024 * 1024;
const RESERVED_IMAGE_KEYS = new Set([
  "model",
  "prompt",
  "size",
  "resolution",
  "quality",
  "complexity",
  "background",
  "output_format",
  "response_format",
  "n",
  "image",
  "images",
  "image[]",
  "mask",
  "markup",
]);

export function normalizeGatewayBaseUrl(rawAddr) {
  let addr = String(rawAddr || "").trim();
  if (!addr) return "http://127.0.0.1:3425";
  if (addr.startsWith(":")) {
    addr = `127.0.0.1${addr}`;
  }
  if (!/^https?:\/\//i.test(addr)) {
    addr = `http://${addr}`;
  }
  try {
    const u = new URL(addr);
    if (u.hostname === "0.0.0.0" || u.hostname === "::" || u.hostname === "[::]") {
      u.hostname = "127.0.0.1";
    }
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return "http://127.0.0.1:3425";
  }
}

export function extractPortFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.port) return Number(u.port);
    return u.protocol === "https:" ? 443 : 80;
  } catch {
    return 3425;
  }
}

function gatewayHeaders(gatewayKey, extra = {}) {
  const headers = {
    "Cache-Control": "no-store",
    ...extra,
  };
  if (gatewayKey) {
    headers.Authorization = `Bearer ${gatewayKey}`;
  }
  return headers;
}

async function readUpstreamError(res) {
  const text = await res.text().catch(() => "");
  if (!text) return `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(text);
    const msg =
      parsed?.error?.message ||
      (typeof parsed?.error === "string" ? parsed.error : "") ||
      parsed?.message ||
      text;
    return `HTTP ${res.status}: ${String(msg).slice(0, 600)}`;
  } catch {
    return `HTTP ${res.status}: ${text.slice(0, 600)}`;
  }
}

async function readBoundedBytes(res, maxBytes = MAX_REMOTE_IMAGE_BYTES) {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    throw new Error(`上游返回图片超过体积上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`上游返回图片超过体积上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`上游返回图片超过体积上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function decodeBase64Data(value) {
  let raw = String(value || "").trim();
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    if (comma < 0) throw new Error("上游返回了无效的 data URL");
    raw = raw.slice(comma + 1);
  }
  return Buffer.from(raw.replace(/\s+/g, ""), "base64");
}

function isCustomPixelSize(size) {
  return /^\d+x\d+$/i.test(String(size || "").trim());
}

function hasNonStringExtra(extra) {
  if (!extra || typeof extra !== "object") return false;
  return Object.values(extra).some((v) => typeof v !== "string");
}

function cleanExtra(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return {};
  const out = {};
  for (const [k, v] of Object.entries(extra)) {
    const key = String(k).trim();
    if (!key || RESERVED_IMAGE_KEYS.has(key) || v === undefined) continue;
    out[key] = v;
  }
  return out;
}

function longFetchInit(init) {
  if (typeof globalThis.Bun !== "undefined") {
    return { ...init, timeout: false };
  }
  return init;
}

export function createMagpieClient({ getBaseUrl, getGatewayKey }) {
  let modelCache = { at: 0, data: null };

  function baseUrl() {
    return normalizeGatewayBaseUrl(getBaseUrl());
  }

  function apiKey() {
    return String(getGatewayKey?.() || "").trim();
  }

  return {
    getBaseUrl: baseUrl,

    async health() {
      const url = `${baseUrl()}/v1/models?kind=image`;
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: gatewayHeaders(apiKey()),
          signal: AbortSignal.timeout(5000),
        });
        return { ok: res.ok, status: res.status, gatewayUrl: baseUrl() };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          gatewayUrl: baseUrl(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async listModels({ force = false, signal } = {}) {
      const now = Date.now();
      if (!force && modelCache.data && now - modelCache.at < 15_000) {
        return modelCache.data;
      }
      const url = `${baseUrl()}/v1/models?kind=chat,image`;
      const timeoutSig = AbortSignal.timeout(15_000);
      const effectiveSignal =
        signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSig]) : signal || timeoutSig;
      const res = await fetch(url, {
        method: "GET",
        headers: gatewayHeaders(apiKey()),
        signal: effectiveSignal,
      });
      if (!res.ok) {
        throw new Error(`拉取 Magpie 模型列表失败（${await readUpstreamError(res)}）`);
      }
      const payload = await res.json();
      const rows = Array.isArray(payload?.data) ? payload.data : [];

      const imageModels = [];
      const chatModels = [];
      const groups = [];
      const seenImage = new Set();
      const seenChat = new Set();
      const seenGroup = new Set();

      for (const row of rows) {
        const id = String(row?.id || "").trim();
        if (!id) continue;
        const kind = String(row?.kind || "").toLowerCase();
        const displayName = String(row?.display_name || row?.magpie_label || row?.name || id);
        const ownedBy = String(row?.owned_by || (id.includes("/") ? id.split("/")[0] : "magpie"));
        const inputMods = Array.isArray(row?.modalities?.input) ? row.modalities.input : [];
        const endpoints = Array.isArray(row?.supported_endpoint_types) ? row.supported_endpoint_types : [];

        if (kind === "image") {
          if (seenImage.has(id)) continue;
          seenImage.add(id);
          imageModels.push({
            id,
            displayName,
            ownedBy,
            supportsEdit: endpoints.includes("image-edit") || inputMods.includes("image"),
            pickedOnly: Boolean(row?.magpie_picked_only),
            via: String(row?.magpie_via || ""),
          });
        } else {
          if (id.startsWith("group/") && !seenGroup.has(id)) {
            seenGroup.add(id);
            groups.push({ id, displayName, ownedBy: "group" });
          }
          if (!seenChat.has(id)) {
            seenChat.add(id);
            chatModels.push({
              id,
              displayName,
              ownedBy,
              supportsVision: inputMods.includes("image") || Boolean(row?.vision),
              isGroup: id.startsWith("group/") || id.startsWith("auto/"),
            });
          }
        }
      }

      const result = {
        gatewayUrl: baseUrl(),
        fetchedAt: new Date().toISOString(),
        imageModels,
        chatModels,
        groups,
      };
      modelCache = { at: now, data: result };
      return result;
    },

    async generateImage(req, signal) {
      const isEdit = req.mode === "image-to-image";
      const extra = cleanExtra(req.extra);
      const size = String(req.size || "").trim();
      const resolution = String(req.resolution || "").trim();
      const quality = String(req.quality || "").trim();
      const background = String(req.background || "").trim();
      let outputFormat = String(req.outputFormat || "").trim().toLowerCase();
      if (outputFormat === "jpg") outputFormat = "jpeg";
      if (background === "transparent" && outputFormat === "jpeg") {
        outputFormat = "png";
      }

      const commonFields = {
        prompt: req.prompt,
        n: 1,
        response_format: "b64_json",
      };
      if (req.model && String(req.model).trim()) {
        commonFields.model = String(req.model).trim();
      }
      if (size && size !== "auto") {
        commonFields.size = size;
      }
      if (resolution && resolution !== "auto" && !isCustomPixelSize(size)) {
        commonFields.resolution = resolution;
      }
      if (quality && quality !== "auto") {
        commonFields.quality = quality;
      }
      if (background && background !== "auto") {
        commonFields.background = background;
      }
      if (outputFormat && outputFormat !== "auto") {
        commonFields.output_format = outputFormat;
      }

      let res;
      if (isEdit) {
        if (!Array.isArray(req.inputImages) || req.inputImages.length === 0) {
          throw new Error("图生图至少需要 1 张参考图");
        }
        const endpoint = `${baseUrl()}/v1/images/edits`;
        if (hasNonStringExtra(extra)) {
          const images = await Promise.all(
            req.inputImages.map(async (img) => {
              const bytes = Buffer.isBuffer(img.bytes) ? img.bytes : await fs.promises.readFile(img.absPath);
              const mime = detectImageMime(bytes) || img.mime || "image/png";
              return `data:${mime};base64,${bytes.toString("base64")}`;
            }),
          );
          const body = { ...extra, ...commonFields, images };
          res = await fetch(
            endpoint,
            longFetchInit({
              method: "POST",
              headers: gatewayHeaders(apiKey(), { "Content-Type": "application/json" }),
              body: JSON.stringify(body),
              signal,
            }),
          );
        } else {
          const form = new FormData();
          for (const [k, v] of Object.entries(commonFields)) {
            form.append(k, String(v));
          }
          for (const [k, v] of Object.entries(extra)) {
            form.append(k, String(v));
          }
          for (let i = 0; i < req.inputImages.length; i += 1) {
            const img = req.inputImages[i];
            const bytes = Buffer.isBuffer(img.bytes) ? img.bytes : await fs.promises.readFile(img.absPath);
            const mime = detectImageMime(bytes) || img.mime || "image/png";
            const fileName = img.originalName || `ref-${i + 1}.${extensionFromMime(mime)}`;
            form.append("image[]", new Blob([bytes], { type: mime }), path.basename(fileName));
          }
          res = await fetch(
            endpoint,
            longFetchInit({
              method: "POST",
              headers: gatewayHeaders(apiKey()),
              body: form,
              signal,
            }),
          );
        }
      } else {
        const endpoint = `${baseUrl()}/v1/images/generations`;
        const body = { ...extra, ...commonFields };
        res = await fetch(
          endpoint,
          longFetchInit({
            method: "POST",
            headers: gatewayHeaders(apiKey(), { "Content-Type": "application/json" }),
            body: JSON.stringify(body),
            signal,
          }),
        );
      }

      if (!res.ok) {
        throw new Error(await readUpstreamError(res));
      }

      const contentType = String(res.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
      if (contentType.startsWith("image/") && contentType !== "image/svg+xml") {
        const buf = await readBoundedBytes(res);
        const mime = detectImageMime(buf) || contentType;
        return {
          bytes: buf,
          mime,
          revisedPrompt: "",
          actualSize: "",
          actualQuality: "",
          outputFormat: extensionFromMime(mime),
        };
      }

      const payload = await res.json();
      const list = Array.isArray(payload?.data) ? payload.data : [];
      for (const item of list) {
        if (item?.b64_json) {
          const buf = decodeBase64Data(item.b64_json);
          const fmt = String(item.output_format || payload.output_format || outputFormat || "png").toLowerCase();
          const mime =
            detectImageMime(buf) ||
            (fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png");
          return {
            bytes: buf,
            mime,
            revisedPrompt: String(item.revised_prompt || payload.revised_prompt || ""),
            actualSize: String(item.size || payload.size || ""),
            actualQuality: String(item.quality || payload.quality || ""),
            outputFormat: extensionFromMime(mime),
          };
        }
        if (typeof item?.url === "string" && /^https?:\/\//i.test(item.url)) {
          const imgRes = await fetch(item.url, longFetchInit({ signal }));
          if (!imgRes.ok) {
            throw new Error(`下载上游图片 URL 失败（HTTP ${imgRes.status}）`);
          }
          const buf = await readBoundedBytes(imgRes);
          const mime = detectImageMime(buf) || "image/png";
          return {
            bytes: buf,
            mime,
            revisedPrompt: String(item.revised_prompt || payload.revised_prompt || ""),
            actualSize: String(item.size || payload.size || ""),
            actualQuality: String(item.quality || payload.quality || ""),
            outputFormat: extensionFromMime(mime),
          };
        }
      }
      throw new Error("Magpie 网关未返回可用图片数据");
    },

    async completeChat({ model, system, messages, temperature = 0.7 }, signal) {
      const endpoint = `${baseUrl()}/v1/chat/completions`;
      const fullMessages = [];
      if (system) {
        fullMessages.push({ role: "system", content: system });
      }
      for (const m of messages || []) {
        fullMessages.push(m);
      }
      const body = {
        model,
        messages: fullMessages,
      };
      if (typeof temperature === "number" && Number.isFinite(temperature) && temperature >= 0) {
        body.temperature = temperature;
      }
      const timeoutSig = AbortSignal.timeout(90_000);
      const effectiveSignal =
        signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSig]) : signal || timeoutSig;

      const res = await fetch(
        endpoint,
        longFetchInit({
          method: "POST",
          headers: gatewayHeaders(apiKey(), { "Content-Type": "application/json" }),
          body: JSON.stringify(body),
          signal: effectiveSignal,
        }),
      );
      if (!res.ok) {
        throw new Error(`提示词模型调用失败（${await readUpstreamError(res)}）`);
      }
      const payload = await res.json();
      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content === "string") {
        const text = content.trim();
        if (!text) throw new Error("提示词模型返回内容为空");
        return text;
      }
      if (Array.isArray(content)) {
        const text = content
          .map((part) => (typeof part === "string" ? part : part?.text || ""))
          .join("\n")
          .trim();
        if (!text) throw new Error("提示词模型返回内容为空");
        return text;
      }
      throw new Error("提示词模型未返回有效文本");
    },
  };
}
