// Bootstrap page hosted under /_magpie/plugin/<token>/ (connect-src 'none').
(() => {
  const DEFAULT_PORT = 3488;
  const statusEl = document.getElementById("status");
  const errEl = document.getElementById("err");
  const retryEl = document.getElementById("retry");
  const spinnerEl = document.getElementById("spinner");

  function randomToken() {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function showError(text) {
    if (spinnerEl) spinnerEl.style.display = "none";
    if (statusEl) statusEl.textContent = "无法启动生图工作台";
    if (errEl) {
      errEl.textContent = text;
      errEl.style.display = "block";
    }
    if (retryEl) {
      retryEl.style.display = "inline-block";
      retryEl.onclick = () => boot();
    }
  }

  function parsePort(v) {
    if (v === undefined || v === null || v === "" || typeof v === "boolean") return DEFAULT_PORT;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    return DEFAULT_PORT;
  }

  function normalizeServiceBase(rawService, fallbackPort) {
    if (rawService) {
      const u = new URL(rawService, location.href);
      if (!u.pathname.endsWith("/")) u.pathname += "/";
      // Preserve ?_o=<origin> so Magpie expands CSP 'self' to the browser origin even behind
      // reverse proxies (e.g. default Nginx proxy_pass) that do not forward Host.
      const origO = new URLSearchParams(location.search).get("_o");
      if (origO) u.searchParams.set("_o", origO);
      u.hash = "";
      return u.href;
    }
    return `http://127.0.0.1:${fallbackPort}/`;
  }

  async function boot() {
    if (spinnerEl) spinnerEl.style.display = "";
    if (errEl) errEl.style.display = "none";
    if (retryEl) retryEl.style.display = "none";
    if (statusEl) statusEl.textContent = "正在连接生图工作台服务…";

    try {
      const api = window.magpie;
      if (!api || !api.ready) {
        throw new Error("Magpie bridge unavailable");
      }
      const theme = await api.ready;
      let opts = {};
      try {
        opts = (await api.options.get()) || {};
      } catch {
        opts = {};
      }
      let token = typeof opts.token === "string" && opts.token.length >= 16 ? opts.token : "";
      if (!token) {
        const nextToken = randomToken();
        try {
          const saved = await api.options.set({ ...opts, token: nextToken });
          if (saved && typeof saved.token === "string" && saved.token.length >= 16) {
            // options.set triggers RestartFor on Magpie's Bun host; reload the bootstrap
            // document so servePluginPage wakes pageHost with the persisted token before
            // navigating to the service URL (critical for desktop direct loopback too).
            if (statusEl) statusEl.textContent = "首次初始化会话令牌，正在启动工作台服务…";
            location.reload();
            return;
          }
          throw new Error("插件会话令牌写入未生效，请点击重试");
        } catch (setErr) {
          // If options.set was rate-limited (e.g. 429 from another tab), re-read persisted options.
          try {
            const latest = (await api.options.get()) || {};
            if (typeof latest.token === "string" && latest.token.length >= 16) {
              token = latest.token;
              opts = latest;
            }
          } catch {
            // handled below
          }
          if (!token) {
            const reason = setErr instanceof Error ? setErr.message : String(setErr);
            throw new Error(`初始化插件会话令牌失败（${reason || "请稍后重试"}）`);
          }
        }
      }

      const port = parsePort(opts.port);
      const base = normalizeServiceBase(api.service, port);

      const hash = new URLSearchParams();
      hash.set("token", token);
      hash.set("dark", theme?.dark ? "1" : "0");
      hash.set("wall", theme?.wall ? "1" : "0");
      if (theme?.lang) hash.set("lang", String(theme.lang));
      if (!api.service && location.href) {
        hash.set("boot", location.href);
      }

      location.replace(`${base}#${hash.toString()}`);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  boot();
})();
