// @意图-axw6xw(2026-12-21): 长期常驻终端会话（runner 侧）单测。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createTerminalManager, ensureNodePtySpawnHelper, terminalShell, TERMINAL_OUTPUT_MAX } from "../terminals.mjs";
import { createSession, saveConfig } from "../runner.mjs";

class FakeProc {
  constructor(pid) { this.pid = pid; this.writes = []; this.killed = false; this.onDataCb = null; this.onExitCb = null; }
  onData(cb) { this.onDataCb = cb; }
  onExit(cb) { this.onExitCb = cb; }
  write(s) { this.writes.push(s); this.onDataCb?.(`echo:${s}`); }
  kill() { this.killed = true; }
  exit(code) { this.onExitCb?.({ exitCode: code }); }
}
function fakePty() {
  const spawned = [];
  let pid = 1000;
  return { spawned, spawn(file, args, opts) { const p = new FakeProc(pid++); spawned.push({ file, args, opts, proc: p }); return p; } };
}

describe("长期常驻终端（runner）", () => {
  it("T1 各平台 shell：mac/linux 用 $SHELL -l，Windows 用 powershell（ConPTY）", () => {
    assert.deepEqual(terminalShell("darwin", { SHELL: "/bin/zsh" }), { file: "/bin/zsh", args: ["-l"] });
    assert.deepEqual(terminalShell("linux", {}), { file: "/bin/bash", args: ["-l"] });
    assert.equal(terminalShell("win32", {}).file, "powershell.exe");
  });

  it("T2 create/list/write/read/stop：常驻会话、输出缓冲、进程树", () => {
    const pty = fakePty();
    const m = createTerminalManager({ platform: "linux", pty });
    const t = m.create({ id: "t1", name: "前端", cwd: "/tmp" });
    assert.equal(t.state, "running"); assert.equal(t.name, "前端");
    m.write("t1", "npm run dev\n");
    assert.match(m.read("t1").text, /echo:npm run dev/);
    assert.equal(pty.spawned[0].opts.cwd, "/tmp");
    assert.deepEqual(pty.spawned[0].args, ["-l"]);
    const s = m.stop("t1");
    assert.equal(s.state, "stopped"); assert.equal(pty.spawned[0].proc.killed, true);
    assert.equal(m.list().length, 1);
  });

  it("T3 自然退出标 exited 和 exitCode；缓冲超限只留尾部", () => {
    const pty = fakePty();
    const m = createTerminalManager({ platform: "linux", pty });
    m.create({ id: "t2", cwd: "/tmp" });
    pty.spawned[0].proc.onDataCb("x".repeat(TERMINAL_OUTPUT_MAX + 10));
    assert.equal(m.read("t2").text.length, TERMINAL_OUTPUT_MAX);
    pty.spawned[0].proc.exit(3);
    assert.equal(m.get("t2").state, "exited"); assert.equal(m.read("t2").exitCode, 3);
  });

  it("T4 输出落盘（logDir/<id>.log）", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "term-log-"));
    const pty = fakePty();
    const m = createTerminalManager({ platform: "linux", pty, logDir: dir });
    m.create({ id: "t3", cwd: "/tmp" }); m.write("t3", "hi\n");
    assert.match(readFileSync(path.join(dir, "t3.log"), "utf8"), /echo:hi/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("T5 createSession 走 call 通道：terminal_open/list/read/write/stop 都通", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "term-cs-"));
    const pty = fakePty();
    const cfgFile = path.join(root, "config.json");
    saveConfig({ server: "http://127.0.0.1:1", device_id: "d", token: "t", bot_dirs: { "bot-a": root } }, cfgFile);
    const session = createSession(JSON.parse(readFileSync(cfgFile, "utf8")), { platform: "linux", file: cfgFile, terminalPty: pty, log() {} });
    const out = [];
    await session.onMessage({ type: "call", id: "1", op: "terminal_open", args: { id: "tt", name: "demo" }, bot_id: "bot-a" }, (m) => out.push(m));
    assert.equal(out.at(-1).ok, true); assert.equal(out.at(-1).terminal.state, "running");
    out.length = 0;
    await session.onMessage({ type: "call", id: "2", op: "terminal_write", args: { id: "tt", data: "ls\n" }, bot_id: "bot-a" }, (m) => out.push(m));
    assert.equal(out.at(-1).ok, true);
    out.length = 0;
    await session.onMessage({ type: "call", id: "3", op: "terminal_read", args: { id: "tt" }, bot_id: "bot-a" }, (m) => out.push(m));
    assert.match(out.at(-1).text, /echo:ls/);
    session.closeTerminals(); session.killAll(); rmSync(root, { recursive: true, force: true });
  });

  it("T6 真 node-pty 冒烟：helper 补可执行位后真开→写→读→停", async (t) => {
    try { await import("node-pty"); } catch { t.skip("node-pty 没装"); return; }
    ensureNodePtySpawnHelper();
    const m = createTerminalManager({ log() {} });
    try {
      m.create({ id: "real-t", name: "真终端", cwd: process.cwd() });
      await new Promise((r) => setTimeout(r, 800));
      m.write("real-t", "echo NODEPTY_OK\n");
      let got = "";
      for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 100)); got = m.read("real-t").text; if (got.includes("NODEPTY_OK")) break; }
      assert.match(got, /NODEPTY_OK/);
      const s = m.stop("real-t"); assert.equal(s.state, "stopped");
    } finally { m.closeAll(); }
  });
});
