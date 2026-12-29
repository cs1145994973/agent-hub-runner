// @意图#R912(2026-11-20): 官方套餐（登录型）只在这台电脑上用：令牌存本机配置（600，和 R751 搜索 key 一样不出这台电脑），服务器只放占位凭据；
// 服务器把模型请求经 WebSocket 交给这里，换上真令牌、改掉服务器指纹头再发给官方固定域名，回复分段回传；登录 / 刷新用 pi-ai 打包的 oauth.bundle.mjs。
// 第一期四家：kimi-coding、xai（Grok）、github-copilot、openai-codex（king 定，不做 Anthropic）。
// @意图-c625vg(2026-12-29): 加了一家 google-ai-ultra（Google AI Ultra 订阅登录，默认关，服务器开关开着才显示）。
// @意图-w5h4zv(2026-12-29): Google 登录只给自用环境——公共 npm 包 / 公开仓不带 Google 客户端（runner/oauth.google.mjs 不存在）：
//   OFFICIAL 表只有四家；只有同目录带了自用的 oauth.google.mjs（本地 --with-google 打的附加文件，不进 git/npm）才在运行时把 google-ai-ultra 登记进来。
import os from "node:os";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isManualProvider, prepareManual } from "./manual.mjs";

/** 官方套餐：hosts = 只许发往的固定域名（https）；hostSuffix = Copilot 按令牌里的 proxy-ep 换地址，只认这个后缀 */
export const OFFICIAL = {
  "kimi-coding": { name: "Kimi Code", oauth: "kimiCodingOAuth", hosts: ["api.kimi.com"] },
  // @意图-5ncbh3(2026-12-29): 订阅 OAuth 令牌要打订阅代理 cli-chat-proxy.grok.com（打 api.x.ai 会按 API 付费计费报 429 team rate limit 0/0）；api.x.ai 保留在白名单里，会在 prepare 里改写。
  xai: { name: "Grok（xAI）", oauth: "xaiOAuth", hosts: ["api.x.ai", "cli-chat-proxy.grok.com"] },
  "github-copilot": { name: "GitHub Copilot", oauth: "githubCopilotOAuth", hosts: [], hostSuffix: ".githubcopilot.com" },
  "openai-codex": { name: "ChatGPT（Codex）", oauth: "openaiCodexOAuth", hosts: ["chatgpt.com"] },
};
export const OFFICIAL_IDS = Object.keys(OFFICIAL);
/** @意图-w5h4zv(2026-12-29): Google AI Ultra 只在带自用 oauth.google.mjs 的运行器里登记（见 createOfficial 的 official 表）。 */
const GOOGLE_OFFICIAL_ID = "google-ai-ultra";
const GOOGLE_OFFICIAL_SPEC = { name: "Google AI Ultra 套餐", oauth: "googleAiUltraOAuth", hosts: ["generativelanguage.googleapis.com"] };
/** 自用 Google 附加文件默认位置：与 official.mjs 同目录；公开包没有这个文件。 */
export const GOOGLE_BUNDLE_FILE = fileURLToPath(new URL("./oauth.google.mjs", import.meta.url));
/** 令牌离过期不到 5 分钟就先刷新（和 pi 一样） */
export const REFRESH_BEFORE_MS = 5 * 60_000;
export const REFRESH_TIMEOUT_MS = 30_000;
// @意图-5ncbh3(2026-12-29): 登录页被 Cloudflare 拦的探测（仅 xAI 设备码）——设备码出来后顺手 GET 一次登录页，403／拦截页就发 progress 让网页提示换出口；超时 8 秒、正文限读 200KB，失败不影响登录。
export const LOGIN_PAGE_PROBE_TIMEOUT_MS = 8_000;
const LOGIN_PAGE_BLOCKED_RE = /sorry,\s*you have been blocked|you are unable to access|attention required|cf-error-details|just a moment/i;
const LOGIN_BLOCKED_MSG = "登录页被 Cloudflare 拦了（当前出口 IP 被封），在浏览器里打不开；换个代理节点或网络再试";
// @意图-5ncbh3(2026-12-29): xAI 订阅转发目标代理与客户端版本头（不带版本头会被 426）；调用方已带同名头就保留不覆盖。
export const XAI_CHAT_PROXY_HOST = "cli-chat-proxy.grok.com";
export const XAI_CLIENT_VERSION = "1.0.46";
export const OFFICIAL_ERR = {
  unknown: "不认识的官方套餐",
  notLoggedIn: (name) => `这台电脑还没登录「${name}」，请在网页「设置 → 我的模型」里这台电脑下面点「登录」`,
  expired: (name) => `「${name}」在这台电脑上的登录已失效，请在网页「设置 → 我的模型」里重新登录`,
  blocked: (host) => `官方套餐只许发往官方地址，${host} 不在名单里，已拦下`,
};
/** 服务器给的这些头一律不带出去：鉴权换成本机真令牌，连接相关的交给本机 fetch */
const DROP_HEADERS = new Set(["authorization", "x-api-key", "proxy-authorization", "cookie", "host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer"]);
/** 回给服务器时去掉：本机 fetch 已经解压，长度也变了 */
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]);
const STAINLESS_OS = { darwin: "MacOS", win32: "Windows", linux: "Linux", freebsd: "FreeBSD", openbsd: "OpenBSD", android: "Android" };
// @意图-c625vg(2026-12-29): 过期判定认 Google 两版原文：1.11「sign-in is no longer valid」、1.12「Please sign in again」（新原文就在 1.12）。
const UNAUTHORIZED = /unauthori[sz]ed|invalid_grant|\b40[13]\b|forbidden|please sign in again|sign-?in is no longer valid/i;

class OfficialError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** 服务器 SDK 带的系统指纹（x-stainless-*、pi 的 User-Agent）改成这台电脑的，不让官方看出请求是从服务器来的 */
export function rewriteFingerprint(headers, sys = { platform: process.platform, arch: process.arch, release: os.release(), node: process.version }) {
  const out = { ...headers };
  if ("x-stainless-os" in out) out["x-stainless-os"] = STAINLESS_OS[sys.platform] ?? `Other:${sys.platform}`;
  if ("x-stainless-arch" in out) out["x-stainless-arch"] = sys.arch === "ia32" ? "x32" : sys.arch === "x64" || sys.arch === "arm64" || sys.arch === "arm" ? sys.arch : `other:${sys.arch}`;
  if ("x-stainless-runtime" in out) out["x-stainless-runtime"] = "node";
  if ("x-stainless-runtime-version" in out) out["x-stainless-runtime-version"] = sys.node;
  if (typeof out["user-agent"] === "string" && /^pi \([^)]*\)$/.test(out["user-agent"])) out["user-agent"] = `pi (${sys.platform} ${sys.release}; ${sys.arch})`;
  return out;
}

const httpUrl = (v) => { try { const u = new URL(String(v)); return u.protocol === "https:" || u.protocol === "http:" ? u.href : null; } catch { return null; } };
/** 只把网页要用的几样字段回给服务器（链接只认 http/https） */
export function cleanEvent(e) {
  if (!e || typeof e !== "object") return null;
  if (e.type === "device_code") return { type: "device_code", userCode: String(e.userCode ?? ""), url: httpUrl(e.verificationUri), expiresInSeconds: Number(e.expiresInSeconds) || null };
  if (e.type === "auth_url") return { type: "auth_url", url: httpUrl(e.url), instructions: typeof e.instructions === "string" ? e.instructions : null };
  if (e.type === "progress" || e.type === "info") return { type: "progress", message: String(e.message ?? e.text ?? "") };
  return null;
}

/** 回给服务器的登录状态：不带任何令牌，只有 Copilot 的可用模型列表 */
export function metaOf(provider, cred) {
  if (provider === "github-copilot" && Array.isArray(cred?.availableModelIds)) return { availableModelIds: cred.availableModelIds.filter((x) => typeof x === "string").slice(0, 200) };
  return {};
}

/**
 * 官方套餐管理：cfg.official = { [provider]: 凭据 }，save() 立刻写回配置文件（600）。
 * deps：oauth（测试注入；默认按需 import 打包的 oauth.bundle.mjs）、fetchImpl、now、sys（指纹）。
 */
export function createOfficial(cfg, { save, log = () => {}, oauth, googleOAuth, googleBundleFile = GOOGLE_BUNDLE_FILE, fetchImpl = (...a) => globalThis.fetch(...a), now = Date.now, sys } = {}) {
  const refreshing = new Map(); // provider → 正在刷新的 Promise（同一时刻只刷一次）
  const logins = new Map(); // login_id → { provider, ac, input }
  const fetches = new Map(); // 请求 id → AbortController
  // @意图-w5h4zv(2026-12-29): Google 只在「有自用 oauth.google.mjs」或测试注入 googleOAuth（/oauth 里带 googleAiUltraOAuth）时登记；公共包里这家的任何请求都按「不认识的官方套餐」拒。
  const injectedGoogle = googleOAuth ?? (oauth && oauth.googleAiUltraOAuth) ?? null;
  let googleFilePresent = !!injectedGoogle;
  if (!googleFilePresent) { try { googleFilePresent = existsSync(googleBundleFile); } catch { googleFilePresent = false; } }
  const official = googleFilePresent ? { ...OFFICIAL, [GOOGLE_OFFICIAL_ID]: GOOGLE_OFFICIAL_SPEC } : OFFICIAL;
  const officialIds = Object.keys(official);
  let bundle = oauth ? Promise.resolve(oauth) : null;
  let googleModule = injectedGoogle ? Promise.resolve({ googleAiUltraOAuth: injectedGoogle }) : null;
  const getOAuth = async (provider) => {
    const spec = official[provider];
    if (!spec) throw new OfficialError("unknown", OFFICIAL_ERR.unknown);
    if (provider === GOOGLE_OFFICIAL_ID) {
      googleModule ??= import(pathToFileURL(googleBundleFile).href);
      const gm = await googleModule;
      if (!gm.googleAiUltraOAuth) throw new OfficialError("unknown", OFFICIAL_ERR.unknown);
      return gm.googleAiUltraOAuth;
    }
    bundle ??= import("./oauth.bundle.mjs");
    const m = await bundle;
    const o = m[spec.oauth];
    if (!o) throw new OfficialError("unknown", OFFICIAL_ERR.unknown);
    return o;
  };
  const creds = () => (cfg.official && typeof cfg.official === "object" ? cfg.official : (cfg.official = {}));
  const write = (provider, cred) => { const all = creds(); if (cred) all[provider] = cred; else delete all[provider]; save?.(); };

  function status() {
    const out = {};
    for (const id of officialIds) {
      const c = creds()[id];
      if (c && typeof c.refresh === "string") out[id] = { logged_in: true, meta: metaOf(id, c) };
    }
    return out;
  }

  // @意图#R912(2026-11-20): 令牌到期前刷新；同一家同一时刻只刷一次（Kimi 令牌 15 分钟、刷新会换 refresh 令牌），刷完立刻写回；刷新被拒就删掉本机凭据、提示重新登录
  async function freshCred(provider) {
    const cur = creds()[provider];
    if (!cur) throw new OfficialError("not_logged_in", OFFICIAL_ERR.notLoggedIn(official[provider].name));
    if (typeof cur.expires === "number" && cur.expires - now() > REFRESH_BEFORE_MS) return cur;
    let p = refreshing.get(provider);
    if (!p) {
      p = (async () => {
        try {
          const o = await getOAuth(provider);
          const next = await o.refresh(cur, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
          const merged = { ...cur, ...next, type: "oauth" };
          write(provider, merged);
          log(`「${official[provider].name}」令牌已刷新`);
          return merged;
        } catch (e) {
          if (UNAUTHORIZED.test(e?.message ?? "")) {
            write(provider, undefined);
            throw new OfficialError("login_expired", OFFICIAL_ERR.expired(official[provider].name));
          }
          throw e;
        } finally { refreshing.delete(provider); }
      })();
      refreshing.set(provider, p);
    }
    return p;
  }

  /** 把服务器转来的请求改成发往官方的真请求：地址白名单、去掉服务器给的鉴权、换真令牌、改指纹 */
  async function prepare(msg) {
    // @意图#R982(2026-11-25): 手动 API key 服务商（hub_ 前缀）走 prepareManual：不换鉴权原样转发、key 不落盘；
    // 官方套餐仍走地址白名单＋换真令牌（互不影响）。
    if (isManualProvider(msg.provider)) return prepareManual(msg);
    const provider = msg.provider;
    const spec = official[provider];
    if (!spec) throw new OfficialError("unknown", OFFICIAL_ERR.unknown);
    const cred = await freshCred(provider);
    const o = await getOAuth(provider);
    const auth = (await o.toAuth(cred)) ?? {};
    let url;
    try { url = new URL(String(msg.url)); } catch { throw new OfficialError("blocked", OFFICIAL_ERR.blocked(String(msg.url))); }
    if (provider === "github-copilot" && auth.baseUrl) { const b = new URL(auth.baseUrl); url = new URL(`${url.pathname}${url.search}`, b.origin); }
    // @意图-5ncbh3(2026-12-29): xAI 订阅令牌只改写到订阅代理（只改 api.x.ai，保留 path/query，https 默认端口）；其它地址走原白名单校验。
    if (provider === "xai" && url.protocol === "https:" && !url.username && !url.password
      && url.hostname.toLowerCase() === "api.x.ai" && (url.port === "" || url.port === "443")) {
      url.hostname = XAI_CHAT_PROXY_HOST;
      url.port = "";
    }
    const host = url.hostname.toLowerCase();
    const ok = url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443")
      && (spec.hosts.includes(host) || (spec.hostSuffix && host.endsWith(spec.hostSuffix))
        || (provider === "github-copilot" && auth.baseUrl && new URL(auth.baseUrl).hostname === host));
    if (!ok) throw new OfficialError("blocked", OFFICIAL_ERR.blocked(url.host || String(msg.url)));
    let headers = {};
    for (const pair of Array.isArray(msg.headers) ? msg.headers : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string") continue;
      const k = pair[0].toLowerCase();
      if (!DROP_HEADERS.has(k)) headers[k] = pair[1];
    }
    headers = rewriteFingerprint(headers, sys);
    if (provider === "xai" && headers["x-grok-client-version"] === undefined) headers["x-grok-client-version"] = XAI_CLIENT_VERSION;
    for (const [k, v] of Object.entries(auth.headers ?? {})) headers[k.toLowerCase()] = String(v);
    if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
    if (provider === "openai-codex" && typeof cred.accountId === "string") headers["chatgpt-account-id"] = cred.accountId;
    const method = typeof msg.method === "string" ? msg.method.toUpperCase() : "GET";
    const body = typeof msg.body === "string" && method !== "GET" && method !== "HEAD" ? Buffer.from(msg.body, "base64") : undefined;
    return { url: url.href, init: { method, headers, body, redirect: "manual" } };
  }

  // @意图#R912(2026-11-20): 转发一次模型请求：回复头 + 分段 base64 回传；服务器叫停（abort）立刻断开对官方的请求、不再回任何数据段
  async function relay(send, msg) {
    const { id } = msg;
    const ac = new AbortController();
    fetches.set(id, ac);
    try {
      const { url, init } = await prepare(msg);
      if (ac.signal.aborted) return;
      const res = await fetchImpl(url, { ...init, signal: ac.signal });
      if (ac.signal.aborted) { void res.body?.cancel().catch(() => {}); return; }
      const headers = [];
      res.headers.forEach((v, k) => { if (!DROP_RESPONSE_HEADERS.has(k.toLowerCase())) headers.push([k, v]); });
      send({ type: "model_head", id, status: res.status, status_text: res.statusText, headers });
      if (res.body) {
        for await (const chunk of res.body) {
          if (ac.signal.aborted) break;
          send({ type: "model_chunk", id, data: Buffer.from(chunk).toString("base64") });
        }
      }
      if (!ac.signal.aborted) send({ type: "model_end", id });
    } catch (e) {
      if (!ac.signal.aborted) send({ type: "model_error", id, code: e?.code ?? "network", error: e?.message ?? String(e) });
    } finally { fetches.delete(id); }
  }

  // @意图#R912(2026-11-20): 网页点「登录」：在这台电脑上走 pi 的登录流程（Kimi / Grok / Copilot 设备码，Codex 本机 1455 回调或粘贴回调地址），
  // 链接和确认码经服务器显示在网页上；成功后令牌只写本机配置
  function login(send, msg) {
    const { login_id: loginId, provider } = msg;
    const spec = official[provider];
    if (!spec || typeof loginId !== "string" || !loginId) { send({ type: "result", id: msg.id, ok: false, error: OFFICIAL_ERR.unknown }); return; }
    for (const [lid, l] of logins) if (l.provider === provider) { l.ac.abort(); logins.delete(lid); } // 同一家只留最新一次
    const ac = new AbortController();
    const entry = { provider, ac, input: null, probeAc: null };
    logins.set(loginId, entry);
    const event = (e) => { if (!ac.signal.aborted && e) send({ type: "official_login_event", login_id: loginId, provider, event: e }); };
    // @意图-5ncbh3(2026-12-29): 设备码出来后探测一次登录页：被 Cloudflare 拦（403 或拦截页标记）就发 progress 提示；取消／登录结束会中止探测。
    const probeLoginPage = (url) => {
      const probeAc = new AbortController();
      entry.probeAc = probeAc;
      const onCancel = () => probeAc.abort();
      ac.signal.addEventListener("abort", onCancel, { once: true });
      const timer = setTimeout(() => probeAc.abort(), LOGIN_PAGE_PROBE_TIMEOUT_MS);
      void (async () => {
        try {
          const res = await fetchImpl(url, { method: "GET", redirect: "manual", signal: probeAc.signal });
          let text = "";
          try { text = (await res.text()).slice(0, 200_000); } catch { /* 读不到正文就只看状态码 */ }
          const blocked = res.status === 403 || LOGIN_PAGE_BLOCKED_RE.test(text);
          if (blocked && !ac.signal.aborted) event({ type: "progress", message: LOGIN_BLOCKED_MSG });
        } catch { /* 探测失败／超时不影响登录 */ }
        finally { clearTimeout(timer); ac.signal.removeEventListener("abort", onCancel); }
      })();
    };
    let probed = false;
    send({ type: "result", id: msg.id, ok: true });
    log(`开始登录「${spec.name}」`);
    void (async () => {
      try {
        const o = await getOAuth(provider);
        const interaction = {
          signal: ac.signal,
          notify: (e) => {
            const ce = cleanEvent(e);
            event(ce);
            if (provider === "xai" && ce?.type === "device_code" && ce.url && !probed) { probed = true; probeLoginPage(ce.url); }
          },
          prompt: (p) => {
            if (p?.type === "select") return Promise.resolve(provider === "openai-codex" ? "browser" : String(p.options?.[0]?.id ?? ""));
            if (p?.type === "manual_code") {
              event({ type: "need_input", message: "如果浏览器不在这台电脑上，登录完把浏览器地址栏里的回调地址粘贴过来" });
              return new Promise((resolve, reject) => {
                entry.input = resolve;
                const stop = () => reject(new Error("Login cancelled"));
                p.signal?.addEventListener("abort", stop, { once: true });
                ac.signal.addEventListener("abort", stop, { once: true });
              });
            }
            return Promise.resolve(""); // Copilot 问企业域名：留空 = github.com
          },
        };
        const cred = await o.login(interaction);
        if (ac.signal.aborted) return;
        write(provider, { ...cred, type: "oauth" });
        log(`「${spec.name}」登录成功，令牌只存在这台电脑上`);
        send({ type: "official_login_event", login_id: loginId, provider, done: true, meta: metaOf(provider, cred) });
      } catch (e) {
        if (!ac.signal.aborted) send({ type: "official_login_event", login_id: loginId, provider, error: e?.message ?? String(e) });
      } finally { entry.probeAc?.abort(); if (logins.get(loginId) === entry) logins.delete(loginId); }
    })();
  }

  function loginInput(send, msg) {
    const l = logins.get(msg.login_id);
    if (!l?.input) { send({ type: "result", id: msg.id, ok: false, error: "这次登录现在不需要粘贴" }); return; }
    l.input(String(msg.input ?? ""));
    l.input = null;
    send({ type: "result", id: msg.id, ok: true });
  }

  function loginCancel(send, msg) {
    const l = logins.get(msg.login_id);
    if (l) { l.ac.abort(); logins.delete(msg.login_id); }
    send({ type: "result", id: msg.id, ok: true });
  }

  function logout(send, msg) {
    if (!official[msg.provider]) { send({ type: "result", id: msg.id, ok: false, error: OFFICIAL_ERR.unknown }); return; }
    write(msg.provider, undefined);
    log(`已退出「${official[msg.provider].name}」，本机令牌已删`);
    send({ type: "result", id: msg.id, ok: true });
  }

  return {
    status, freshCred, prepare, relay, login, loginInput, loginCancel, logout,
    /** 服务器叫停：断开对官方的请求 / 取消正在进行的登录 */
    abort(id) { fetches.get(id)?.abort(); },
    killAll() { for (const ac of fetches.values()) ac.abort(); fetches.clear(); for (const l of logins.values()) l.ac.abort(); logins.clear(); },
    handles(type) { return type === "model_fetch" || type === "official_login" || type === "official_login_input" || type === "official_login_cancel" || type === "official_logout"; },
    onMessage(msg, send) {
      if (msg.type === "model_fetch") return relay(send, msg);
      if (msg.type === "official_login") return login(send, msg);
      if (msg.type === "official_login_input") return loginInput(send, msg);
      if (msg.type === "official_login_cancel") return loginCancel(send, msg);
      if (msg.type === "official_logout") return logout(send, msg);
      return undefined;
    },
  };
}
