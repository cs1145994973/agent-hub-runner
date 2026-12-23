// @意图-axw6xw(2026-12-21): 长期常驻终端会话——runner 侧管理。每个终端一个常驻 shell 子进程（PTY），不挂 opBash 的
// 单次命令超时；输出进滚动缓冲并落盘；停止按平台杀整棵进程树；电脑重启或运行器重启后不恢复（服务端标「已断开」）。
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 每个终端保留的滚动输出上限（字符）——超出只留后面这一段。 */
export const TERMINAL_OUTPUT_MAX = 1024 * 1024;
export const TERMINAL_COLS = 120;
export const TERMINAL_ROWS = 30;

const require = createRequire(import.meta.url);

/**
 * @意图-axw6xw(2026-12-21) R975 整改：node-pty 1.1.0 的 macOS 预编译 spawn-helper 没有执行位（644），
 * 真机 node-pty.spawn 会直接报 posix_spawnp failed（chmod +x 后正常）。首次 spawn 前给 prebuilds 和 build/Release 的
 * spawn-helper 补 0o755。
 */
export function ensureNodePtySpawnHelper() {
  if (process.platform === "win32") return;
  let dir;
  try { dir = path.dirname(require.resolve("node-pty/package.json")); } catch { return; }
  const candidates = [
    path.join(dir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    path.join(dir, "build", "Release", "spawn-helper"),
    path.join(dir, "build", "Debug", "spawn-helper"),
  ];
  for (const file of candidates) {
    try {
      const st = fs.statSync(file);
      if ((st.mode & 0o111) === 0) fs.chmodSync(file, st.mode | 0o755);
    } catch { /* 文件不存在不是错（build 目录可能没有） */ }
  }
}

/** 默认的 PTY 实现：node-pty（唯一的新依赖）。测试可注入假 pty。 */
function defaultPty() {
  try {
    const m = require("node-pty");
    ensureNodePtySpawnHelper();
    return m;
  } catch (e) {
    throw new Error(`终端组件没装（node-pty）：${e?.message ?? e}`);
  }
}

/** 各平台的 shell：macOS/Linux 用 $SHELL -l（zsh/bash），Windows 没有 bash 用 powershell.exe（ConPTY）。 */
export function terminalShell(platform = process.platform, env = process.env) {
  if (platform === "win32") return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile"] };
  const file = (env.SHELL && env.SHELL.trim()) || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return { file, args: ["-l"] };
}

function killTree(proc, platform = process.platform) {
  const pid = proc?.pid;
  if (!pid) return;
  if (platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* 进程已经没了 */ }
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { /* 进程组可能不在了 */ }
  try { proc.kill("SIGKILL"); } catch { /* ignore */ }
}

/**
 * 终端会话管理器（createSession 里一个进程一份，session 内共享）。
 * @param {object} opts
 * @param {NodeJS.Platform} [opts.platform]
 * @param {(s: string) => void} [opts.log]
 * @param {{ spawn: Function } | null} [opts.pty] 注入假 pty（测试用）；不传＝node-pty
 * @param {string | null} [opts.logDir] 输出落盘目录（每个终端一个 <id>.log）
 */
export function createTerminalManager({ platform = process.platform, log = () => {}, pty = null, logDir = null } = {}) {
  const terminals = new Map(); // id -> record (含内部 proc；对外只给摘要)
  let n = 0;

  const summary = (r) => ({ id: r.id, name: r.name, cwd: r.cwd, state: r.state, pid: r.pid,
    startedAt: r.startedAt, exitCode: r.exitCode, cols: r.cols, rows: r.rows });

  function append(r, data) {
    const s = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    r.text += s;
    if (r.text.length > TERMINAL_OUTPUT_MAX) r.text = r.text.slice(-TERMINAL_OUTPUT_MAX);
    if (logDir) {
      try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); fs.appendFileSync(path.join(logDir, `${r.id}.log`), s); } catch (e) { log(`终端输出落盘失败 ${r.id}: ${e?.message ?? e}`); }
    }
  }

  function create({ id, name = "", cwd, cols = TERMINAL_COLS, rows = TERMINAL_ROWS } = {}) {
    if (!id || typeof id !== "string") throw new Error("终端的 id 是空的");
    if (!cwd) throw new Error("终端的工作目录是空的");
    if (terminals.has(id)) throw new Error(`已经有这个终端：${id}`);
    const sh = terminalShell(platform);
    const impl = pty ?? defaultPty();
    const proc = impl.spawn(sh.file, sh.args, {
      name: "xterm-256color", cols, rows, cwd,
      env: { ...process.env, TERM: "xterm-256color", LANG: process.env.LANG ?? "en_US.UTF-8" },
    });
    const r = { id, name: name || `终端 ${++n}`, cwd, state: "running", pid: proc.pid ?? null,
      startedAt: new Date().toISOString(), exitCode: null, cols, rows, text: "", proc, stopRequested: false };
    terminals.set(id, r);
    proc.onData((d) => append(r, d));
    proc.onExit(({ exitCode } = {}) => {
      if (r.state === "running") r.state = r.stopRequested ? "stopped" : "exited";
      if (exitCode !== undefined && exitCode !== null) r.exitCode = exitCode;
    });
    log(`终端开了：${r.name}（${id}） cwd=${cwd}`);
    return summary(r);
  }

  function get(id) { return terminals.get(id); }
  function list() { return [...terminals.values()].map(summary); }
  function read(id) {
    const r = terminals.get(id);
    if (!r) throw new Error(`没有这个终端：${id}`);
    return { text: r.text, state: r.state, exitCode: r.exitCode, total: r.text.length };
  }
  function write(id, data) {
    const r = terminals.get(id);
    if (!r) throw new Error(`没有这个终端：${id}`);
    if (r.state !== "running") throw new Error(`终端不在运行（${r.state}）`);
    if (typeof data !== "string") throw new Error("要往终端输入的得是文字");
    r.proc.write(data);
    return { ok: true, bytes: data.length };
  }
  function stop(id) {
    const r = terminals.get(id);
    if (!r) throw new Error(`没有这个终端：${id}`);
    if (r.state === "running") {
      r.stopRequested = true;
      killTree(r.proc, platform);
      r.state = "stopped";
    }
    return summary(r);
  }
  function closeAll() {
    for (const r of terminals.values()) if (r.state === "running") { r.stopRequested = true; try { killTree(r.proc, platform); } catch { /* ignore */ } r.state = "stopped"; }
    terminals.clear();
  }

  return { create, get, list, read, write, stop, closeAll };
}
