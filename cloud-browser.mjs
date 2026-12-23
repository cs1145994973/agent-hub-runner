// @意图-6srgnw(2026-12-17): 云电脑里的浏览器（可交互云电脑浏览器 v1）——运行器这一侧到浏览器宿主进程的客户端。
// 云电脑里浏览器由单独的系统用户（uid 1001）跑：一个常驻的 browser-host 在 /run/cloud-browser/host.sock 上听命令，
// 运行器（uid 1000）只通过这个 unix socket 说话（不能直接读 /workspace/.cloud-browser 里的 profile/cookie）。
// 本文件只管「怎么和 host 说上话」：按行 JSON 请求/响应 + host 主动推的事件（画面帧、标签页变化、关闭）。
// 零第三方依赖（只用 Node 自带 net/fs），和运行器其余部分一致。
import net from "node:net";
import { existsSync } from "node:fs";

/** 运行器启动时 init.sh 传进来的环境变量：浏览器宿主的 unix socket 路径（没有它＝这台电脑不是云电脑 / 老镜像没有浏览器）。 */
export const CLOUD_BROWSER_SOCKET_ENV = "CLOUD_PC_BROWSER_SOCKET";
export const DEFAULT_CLOUD_BROWSER_SOCKET = "/run/cloud-browser/host.sock";
/** 宿主进程不在 / 老镜像没预装浏览器时的提示（不含让人去终端跑 install 的话：云电脑里装不了）。 */
export const CLOUD_BROWSER_UNAVAILABLE = "这台云电脑的镜像还没有预装浏览器，先在「我的电脑」里点一次「重建」（换新系统盘）再用。";
/** 宿主进程说「用户正在用窗口」/「bot 正在操作」这类忙提示由 host 回原文；连不上 socket 用这个兜底。 */
export const CLOUD_BROWSER_DOWN = "云电脑浏览器服务没在跑（可能刚启动还没就绪），过一会儿再试。";
/** 单条命令默认等多久（第一次开 Chromium 可能几秒；打开网页由 host 自己等） */
export const CLOUD_BROWSER_TIMEOUT_MS = 30_000;

/** 这台运行器要不要走云电脑浏览器：init.sh 只在浏览器宿主可用（或镜像带浏览器组件）时才设这个环境变量。 */
export function cloudBrowserSocketOf(env = process.env) {
  const v = env[CLOUD_BROWSER_SOCKET_ENV];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * 心跳/hello 报的浏览器状态：云电脑上按 socket 在不在算「装没装」；
 * 返回 null＝这不是云电脑环境（调用方按本机浏览器 browserStatus 走）。
 */
export function cloudBrowserStatus(env = process.env) {
  const socket = cloudBrowserSocketOf(env);
  if (!socket) return null;
  try {
    const ok = existsSync(socket);
    return { installed: ok, reason: ok ? null : "no_host", version: ok ? "cloud" : null };
  } catch {
    return { installed: false, reason: "no_host", version: null };
  }
}

/**
 * 和浏览器宿主说话的长连接：
 * - 请求：`call(cmd, args, { timeoutMs })` → host 回 `{ id, ok:true, ... }` 或 `{ id, ok:false, error }`；
 * - 事件：host 主动发 `{ event, ... }`（如 frame / tabs / closed），通过 onEvent 交给调用方转发给服务器；
 * - 断了：挂着的请求全部失败（可重试），下次 call 重新连；不自动重发命令（避免重复点击/输入）。
 */
export function createCloudBrowserClient({ socketPath, log = () => {}, timeoutMs = CLOUD_BROWSER_TIMEOUT_MS, netModule = net } = {}) {
  let sock = null;
  let connecting = null;
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  let closed = false;

  const failAll = (reason) => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
  };

  const handleLine = (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.event === "string") {
      for (const fn of [...listeners]) { try { fn(msg); } catch (e) { log(`云电脑浏览器事件处理出错：${e?.message ?? e}`); } }
      return;
    }
    const id = msg.id;
    if (id === undefined || id === null) return;
    const p = pending.get(String(id));
    if (!p) return;
    pending.delete(String(id));
    clearTimeout(p.timer);
    if (msg.ok === true) p.resolve(msg);
    else p.reject(new Error(typeof msg.error === "string" && msg.error ? msg.error : CLOUD_BROWSER_DOWN));
  };

  function connect() {
    if (closed) return Promise.reject(new Error(CLOUD_BROWSER_DOWN));
    if (!socketPath) return Promise.reject(new Error(CLOUD_BROWSER_UNAVAILABLE));
    if (sock && !sock.destroyed && sock.writable) return Promise.resolve(sock);
    if (connecting) return connecting;
    connect: {
      connecting = new Promise((resolve, reject) => {
        const s = netModule.createConnection(socketPath);
        let settled = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          connecting = null;
          if (err) { try { s.destroy(); } catch { /* ignore */ } if (sock === s) sock = null; reject(err); return; }
          sock = s; buf = "";
          resolve(s);
        };
        s.setNoDelay?.(true);
        s.once("connect", () => done(null));
        s.once("error", (e) => {
          if (!settled) { done(existsSync(socketPath) ? new Error(CLOUD_BROWSER_DOWN) : new Error(CLOUD_BROWSER_UNAVAILABLE)); return; }
          if (sock === s) { sock = null; failAll(CLOUD_BROWSER_DOWN); }
          log(`云电脑浏览器连接出错：${e?.message ?? e}`);
        });
        s.on("close", () => {
          if (sock === s) sock = null;
          failAll(CLOUD_BROWSER_DOWN);
        });
        s.setEncoding?.("utf8");
        s.on("data", (chunk) => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) handleLine(line);
          }
          if (buf.length > 4 * 1024 * 1024) buf = ""; // 防御：异常大的一行直接丢
        });
      });
    }
    return connecting;
  }

  /** 发一条命令并等回包。没有 socket / 连不上 → CLOUD_BROWSER_UNAVAILABLE / CLOUD_BROWSER_DOWN。 */
  async function call(cmd, args = {}, opt = {}) {
    if (closed) throw new Error(CLOUD_BROWSER_DOWN);
    const s = await connect();
    const id = String(nextId++);
    const waitMs = Number.isFinite(opt.timeoutMs) ? opt.timeoutMs : timeoutMs;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("云电脑浏览器没回应（这一步超时了），可以再试一次"));
      }, waitMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        s.write(`${JSON.stringify({ id, cmd, args })}\n`);
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        sock = null;
        reject(new Error(CLOUD_BROWSER_DOWN));
      }
    });
  }

  function onEvent(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function close() {
    closed = true;
    failAll(CLOUD_BROWSER_DOWN);
    if (sock) { try { sock.destroy(); } catch { /* ignore */ } sock = null; }
    if (connecting) { /* 由 error/close 收尾 */ }
  }

  return { call, onEvent, close };
}