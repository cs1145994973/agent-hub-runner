// @意图-et8xeu(2026-12-14): MCP 服务端跑在用户电脑上的那一半（方案第二节）：起长驻子进程并转发 stdio、代理远程 HTTP 请求、
// 读本机共享资料库根目录的 mcp.json。服务器只发指令与字节，不碰这台电脑上的文件；
// 远程请求一律拒绝本机回环与内网地址（king 拍板的硬规则，不给开关）；日志里对凭证头脱敏。
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { watch as nodeWatch } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import dns from "node:dns/promises";

/** hello 里报的能力位：服务器据此判断这台电脑的运行器支不支持 MCP（老运行器不报＝不支持）。 */
export const MCP_CAP = "mcp";
/** @意图-kkm286(2026-12-23): 新能力位——支持 mcp_remove_server（从 mcp.json 删一条服务端）；老运行器没有这个位，服务端给「升级运行器」提示。 */
export const MCP_REMOVE_CAP = "mcp_remove";
/** 一台电脑同时最多起几个 MCP 服务端（防滥用）。 */
export const MAX_HANDLES = 16;
/** 一个进程多久没有任何消息就杀掉（防僵尸）。 */
export const IDLE_TIMEOUT_MS = 30 * 60_000;
/** stderr 默认最多回传多少字节，超了截断。 */
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
/** 单条转发分片的上限（WebSocket 单帧有上限）。 */
export const MAX_CHUNK_BYTES = 256 * 1024;
const MCP_TYPES = new Set(["mcp_spawn", "mcp_send", "mcp_close_stdin", "mcp_kill", "mcp_http", "mcp_http_abort", "mcp_config", "mcp_config_result", "mcp_remove_server"]);
export const BLOCKED_TEXT = "这个地址指向本机或内网，远程 MCP 服务端只允许连公网地址";

/** 这台电脑上 MCP 配置文件的固定位置：共享资料库根目录（不跟 bot 的工作目录走）。 */
export const mcpConfigPath = (libraryDir) => path.join(libraryDir, "mcp.json");

/** 是不是 king 拍板要挡的那六个网段：127/8、10/8、172.16/12、192.168/16、169.254/16、::1。 */
export function isPrivateAddress(ip) {
  if (typeof ip !== "string") return false;
  const host = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (host === "::1") return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  return mapped ? isPrivateAddress(mapped[1]) : false;
}

/** 这个网址能不能转发：只认 http/https；本机回环与内网一律拒（含域名解析出来的地址，防改解析）。 */
export async function hostBlocked(url, { lookup = dns.lookup } = {}) {
  let u;
  try { u = new URL(url); } catch { return true; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isPrivateAddress(host)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false; // 公网 IP 字面量，不用再解析
  let addrs;
  try { addrs = await lookup(host, { all: true, verbatim: true }); } catch { return true; } // 解析不出来就不发
  const list = Array.isArray(addrs) ? addrs : [addrs];
  if (list.length === 0) return true;
  return list.some((a) => isPrivateAddress(typeof a === "string" ? a : a?.address));
}

/** 配置里有没有 `!` 开头的值（pi 会把它当命令在服务器上跑）——有就返回原因，运行器上报时就标 invalid。 */
export function bangReasonOf(config) {
  if (!config || typeof config !== "object") return null;
  for (const [k, v] of Object.entries(config.env ?? {})) if (typeof v === "string" && v.startsWith("!")) return `环境变量 ${k} 不能用 !命令 写法`;
  for (const [k, v] of Object.entries(config.headers ?? {})) if (typeof v === "string" && v.startsWith("!")) return `请求头 ${k} 不能用 !命令 写法`;
  const secret = config.oauth?.clientSecret;
  if (typeof secret === "string" && secret.startsWith("!")) return "oauth.clientSecret 不能用 !命令 写法";
  return null;
}

/** 只认这两类形状；别的字段（exposure/enabled 等）由服务器侧覆盖，不往下带。 */
function normalizeServer(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "这一项不是对象" };
  if (typeof raw.command === "string" && raw.command.trim()) {
    const out = { command: raw.command };
    if (Array.isArray(raw.args)) out.args = raw.args.filter((a) => typeof a === "string");
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) out.env = Object.fromEntries(Object.entries(raw.env).filter(([, v]) => typeof v === "string"));
    if (typeof raw.cwd === "string" && raw.cwd.trim()) out.cwd = raw.cwd;
    return { config: out };
  }
  if (typeof raw.url === "string" && raw.url.trim()) {
    const out = { url: raw.url };
    if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) out.headers = Object.fromEntries(Object.entries(raw.headers).filter(([, v]) => typeof v === "string"));
    if (raw.oauth && typeof raw.oauth === "object" && !Array.isArray(raw.oauth)) out.oauth = { ...raw.oauth };
    return { config: out };
  }
  return { error: "既没有 command（本地命令型）也没有 url（远程型）" };
}

/** 把 mcp.json 的原文解析成 { servers, invalid }；文件不存在/坏了回空表 + 一句原因。 */
export function parseMcpConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { servers: {}, invalid: {}, error: "mcp.json 顶层不是对象" };
  const list = raw.mcpServers;
  if (!list || typeof list !== "object" || Array.isArray(list)) return { servers: {}, invalid: {}, error: "mcp.json 里没有 mcpServers" };
  const servers = {};
  const invalid = {};
  for (const [name, value] of Object.entries(list)) {
    if (!name || typeof name !== "string") continue;
    const r = normalizeServer(value);
    if (r.error) { invalid[name] = r.error; continue; }
    const bang = bangReasonOf(value);
    if (bang) { invalid[name] = bang; continue; }
    servers[name] = r.config;
  }
  return { servers, invalid };
}

/** 读本机 mcp.json（权限应为 600；不打印内容）。 */
export async function readMcpConfig(libraryDir) {
  try {
    const raw = await fs.readFile(mcpConfigPath(libraryDir), "utf8");
    return parseMcpConfig(JSON.parse(raw));
  } catch (e) {
    if (e?.code === "ENOENT") return { servers: {}, invalid: {} };
    return { servers: {}, invalid: {}, error: `mcp.json 读不了：${e?.message ?? String(e)}` };
  }
}

/** @意图-kkm286(2026-12-23): MCP 服务端名合法性（服务器传下来的名字；不允许首尾空白、控制字符、过长）。 */
export const MCP_SERVER_NAME_MAX = 100;
export function isValidMcpServerName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= MCP_SERVER_NAME_MAX && name.trim() === name && !/[\u0000-\u001f\u007f]/.test(name);
}

/** 猜一下原文件的缩进（尽量原样保留格式）；猜不到用两空格。 */
function detectIndent(raw) {
  const m = /\n([ \t]+)"/.exec(raw);
  return m ? m[1] : 2;
}

/**
 * @意图-kkm286(2026-12-23): 从共享资料库根目录的 mcp.json 删掉 mcpServers[name] 这一条。
 * 其它顶层键、其它服务端都保留；临时文件＋rename 原子写回、权限 600；name 不存在时不改文件（removed:false）。
 * 回 { ok, removed, servers, invalid, error? }；文件不存在／JSON 坏／name 非法回明确 error，不带文件内容。
 */
export async function removeMcpServer(libraryDir, name) {
  if (!isValidMcpServerName(name)) return { ok: false, removed: false, servers: {}, invalid: {}, error: "服务端名不合法" };
  const file = mcpConfigPath(libraryDir);
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { ok: false, removed: false, servers: {}, invalid: {}, error: "这台电脑的共享资料库里没有 mcp.json" };
    return { ok: false, removed: false, servers: {}, invalid: {}, error: `mcp.json 读不了：${e?.message ?? String(e)}` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, removed: false, servers: {}, invalid: {}, error: "mcp.json 不是合法的 JSON" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, removed: false, servers: {}, invalid: {}, error: "mcp.json 顶层不是对象" };
  const list = parsed.mcpServers;
  if (!list || typeof list !== "object" || Array.isArray(list)) return { ok: false, removed: false, servers: {}, invalid: {}, error: "mcp.json 里没有 mcpServers" };
  if (!Object.prototype.hasOwnProperty.call(list, name)) {
    const cfg = parseMcpConfig(parsed);
    return { ok: true, removed: false, servers: cfg.servers, invalid: cfg.invalid };
  }
  delete list[name];
  const indent = detectIndent(raw);
  const trailing = raw.endsWith("\n") ? "\n" : "";
  const nextText = `${JSON.stringify(parsed, null, indent)}${trailing}`;
  const tmp = path.join(path.dirname(file), `.mcp.json.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    const fh = await fs.open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(nextText, "utf8");
      await fh.sync().catch(() => {});
    } finally { await fh.close(); }
    await fs.chmod(tmp, 0o600).catch(() => {});
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600).catch(() => {});
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    return { ok: false, removed: false, servers: {}, invalid: {}, error: `写回 mcp.json 失败：${e?.message ?? String(e)}` };
  }
  const after = parseMcpConfig(parsed);
  return { ok: true, removed: true, servers: after.servers, invalid: after.invalid };
}

/** 给日志看的地址：只留协议和主机，路径与查询串（可能带凭证）不带。 */
const safeUrl = (url) => { try { const u = new URL(url); return `${u.protocol}//${u.host}`; } catch { return "（地址不合法）"; } };

export function createMcp({ libraryDir, log = () => {}, platform = process.platform, fetchImpl = fetch, lookup = dns.lookup, spawnImpl = nodeSpawn, watchImpl = nodeWatch, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  /** handle → { child, stderrLeft, idle, queue, writing } */
  const procs = new Map();
  /** HTTP 代理请求 id → AbortController */
  const jobs = new Map();
  let names = [];
  let stopWatch = () => {};
  let watchTimer;

  const killGroup = (child) => {
    if (!child?.pid) return;
    if (platform === "win32") {
      try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* 已经没了 */ }
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      return;
    }
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* 进程组已经没了 */ }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  };

  const touch = (h) => {
    const p = procs.get(h);
    if (!p) return;
    clearTimeout(p.idle);
    p.idle = setTimeout(() => { log(`MCP 服务端 ${h} 30 分钟没有任何消息，已停掉`); killGroup(p.child); }, idleTimeoutMs);
    p.idle.unref?.();
  };

  const drop = (h) => { const p = procs.get(h); if (p) { clearTimeout(p.idle); procs.delete(h); } return p; };

  // stdin 背压：McpPipe.write 是同步的，这里自己排队，写不进去等 drain。
  const drain = (p) => {
    p.writing = true;
    while (p.queue.length) {
      const chunk = p.queue.shift();
      let ok = false;
      try { ok = p.child.stdin.write(chunk); } catch { p.queue.length = 0; p.writing = false; return; }
      if (!ok) { p.child.stdin.once("drain", () => drain(p)); return; }
    }
    p.writing = false;
  };

  const handleSpawn = (msg, send) => {
    const id = typeof msg.id === "string" ? msg.id : "";
    const command = typeof msg.command === "string" ? msg.command.trim() : "";
    if (!id || !command) { send({ type: "mcp_spawned", id, ok: false, error: "缺 id 或 command" }); return; }
    if (procs.has(id)) { send({ type: "mcp_spawned", id, ok: false, error: "这个 id 已经有进程在跑" }); return; }
    if (procs.size >= MAX_HANDLES) { send({ type: "mcp_spawned", id, ok: false, error: `这台电脑同时最多起 ${MAX_HANDLES} 个 MCP 服务端` }); return; }
    const args = Array.isArray(msg.args) ? msg.args.filter((a) => typeof a === "string") : [];
    const env = msg.env && typeof msg.env === "object" && !Array.isArray(msg.env)
      ? Object.fromEntries(Object.entries(msg.env).filter(([, v]) => typeof v === "string")) : undefined;
    const cwd = typeof msg.cwd === "string" && msg.cwd.trim() ? msg.cwd : libraryDir;
    const maxStderr = Number.isFinite(msg.max_stderr_bytes) ? Math.max(0, Number(msg.max_stderr_bytes)) : DEFAULT_MAX_STDERR_BYTES;
    let child;
    // 不走 shell：command＋args 原样 spawn（shellFor 是 bash 用的）；stdin 也要管道（MCP 要写）；detached 才有进程组可杀。
    try {
      child = spawnImpl(command, args, { cwd, env: env ? { ...process.env, ...env } : process.env, detached: platform !== "win32", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      send({ type: "mcp_spawned", id, ok: false, error: e?.message ?? String(e) });
      return;
    }
    const p = { child, stderrLeft: maxStderr, idle: undefined, queue: [], writing: false };
    procs.set(id, p);
    touch(id);
    child.stdout?.on("data", (d) => { touch(id); send({ type: "mcp_stdout", handle: id, data: Buffer.from(d).toString("base64") }); });
    child.stderr?.on("data", (d) => {
      touch(id);
      if (p.stderrLeft <= 0) return;
      const buf = p.stderrLeft >= d.length ? d : d.subarray(0, p.stderrLeft);
      p.stderrLeft -= buf.length;
      send({ type: "mcp_stderr", handle: id, data: Buffer.from(buf).toString("base64") });
    });
    child.on("error", (e) => { if (drop(id)) send({ type: "mcp_exit", handle: id, code: null, signal: null, error: e?.message ?? String(e) }); });
    child.on("close", (code, signal) => { if (drop(id)) send({ type: "mcp_exit", handle: id, code: code ?? null, signal: signal ?? null }); });
    send({ type: "mcp_spawned", id, ok: true, handle: id });
  };

  const handleSend = (msg) => {
    const p = procs.get(typeof msg.handle === "string" ? msg.handle : "");
    if (!p || typeof msg.data !== "string" || !p.child.stdin || p.child.stdin.destroyed) return;
    touch(msg.handle);
    p.queue.push(msg.data);
    if (!p.writing) drain(p);
  };

  const handleHttp = async (msg, send) => {
    const id = typeof msg.id === "string" ? msg.id : "";
    const url = typeof msg.url === "string" ? msg.url : "";
    if (!id || !url) { send({ type: "mcp_http_end", id, error: "缺 id 或 url" }); return; }
    if (await hostBlocked(url, { lookup })) { log(`拒绝转发远程 MCP 请求：${safeUrl(url)}`); send({ type: "mcp_http_end", id, error: BLOCKED_TEXT }); return; }
    const method = typeof msg.method === "string" && msg.method ? msg.method.toUpperCase() : "GET";
    const headers = new Headers();
    for (const pair of Array.isArray(msg.headers) ? msg.headers : []) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") { try { headers.append(pair[0], pair[1]); } catch { /* 不合法的头丢掉 */ } }
    }
    const body = typeof msg.body === "string" ? Buffer.from(msg.body, "base64") : undefined;
    const ac = new AbortController();
    jobs.set(id, ac);
    try {
      const res = await fetchImpl(url, { method, headers, ...(body && method !== "GET" && method !== "HEAD" ? { body } : {}), signal: ac.signal });
      // 响应头原样回传（服务器要拿 www-authenticate 等）；凭证不在日志里出现——下面只打方法与主机。
      send({ type: "mcp_http_head", id, status: res.status, headers: [...res.headers.entries()] });
      log(`转发远程 MCP 请求 ${method} ${safeUrl(url)} → ${res.status}`); // 只打方法与主机：请求头/响应头的值（含凭证）一律不进日志
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          for (let off = 0; off < value.length; off += MAX_CHUNK_BYTES) {
            send({ type: "mcp_http_chunk", id, data: Buffer.from(value.subarray(off, Math.min(off + MAX_CHUNK_BYTES, value.length))).toString("base64") });
          }
        }
      }
      send({ type: "mcp_http_end", id });
    } catch (e) {
      send({ type: "mcp_http_end", id, error: e?.message ?? String(e) });
    } finally {
      jobs.delete(id);
    }
  };

  const readNow = async () => { const cfg = await readMcpConfig(libraryDir); names = Object.keys(cfg.servers); return cfg; };

  return {
    /** 这条消息归不归 MCP 管。 */
    handles: (type) => MCP_TYPES.has(type),
    onMessage(msg, send) {
      if (msg.type === "mcp_spawn") return handleSpawn(msg, send);
      if (msg.type === "mcp_send") return handleSend(msg);
      if (msg.type === "mcp_close_stdin") { const p = procs.get(msg.handle); try { p?.child.stdin?.end(); } catch { /* 已经关了 */ } return undefined; }
      if (msg.type === "mcp_kill") { const p = procs.get(msg.handle); if (p) killGroup(p.child); return undefined; }
      if (msg.type === "mcp_http") return handleHttp(msg, send);
      if (msg.type === "mcp_http_abort") { jobs.get(msg.id)?.abort(); jobs.delete(msg.id); return undefined; }
      if (msg.type === "mcp_config") return readNow().then((cfg) => send({ type: "mcp_config_result", id: msg.id, ok: true, servers: cfg.servers, invalid: cfg.invalid, ...(cfg.error ? { error: cfg.error } : {}) }));
      // @意图-kkm286(2026-12-23): 卸载——删 mcp.json 里一条；成功删了才更新名字缓存并立即发 mcp_servers_changed（watcher 之后还会触发一次，幂等）。
      if (msg.type === "mcp_remove_server") return removeMcpServer(libraryDir, msg.name).then((r) => {
        if (r.ok) names = Object.keys(r.servers ?? {});
        send({ type: "mcp_remove_server_result", id: msg.id, ...r });
        if (r.ok && r.removed) send({ type: "mcp_servers_changed", servers: [...names] });
      });
      return undefined;
    },
    /** 通用 abort：取消这一次的 HTTP 代理。 */
    abort(id) { if (typeof id === "string") { jobs.get(id)?.abort(); jobs.delete(id); } },
    /** 断线 / 退出时杀光所有 MCP 进程（管道断了不能挂起续传）。 */
    killAll() {
      for (const ac of jobs.values()) ac.abort();
      jobs.clear();
      for (const p of procs.values()) { clearTimeout(p.idle); killGroup(p.child); }
      procs.clear();
    },
    /** hello / 心跳报的 MCP 服务端名列表（只有名字；完整配置等服务器用 mcp_config 来要）。 */
    serverNames: () => [...names],
    /** 启动时读一次配置并盯着文件变（去抖 500ms），变了就告诉服务器。 */
    async watchConfig(send) {
      await readNow();
      try {
        const w = watchImpl(path.dirname(mcpConfigPath(libraryDir)), (_ev, name) => {
          if (name && name !== "mcp.json") return;
          clearTimeout(watchTimer);
          watchTimer = setTimeout(() => { void readNow().then(() => send({ type: "mcp_servers_changed", servers: [...names] })); }, 500);
          watchTimer.unref?.();
        });
        w.unref?.();
        stopWatch = () => { clearTimeout(watchTimer); try { w.close(); } catch { /* ignore */ } };
      } catch { stopWatch = () => {}; }
      return stopWatch;
    },
    stopWatch() { stopWatch(); },
    /** 测试用：现在起了几个进程。 */
    running: () => procs.size,
  };
}
