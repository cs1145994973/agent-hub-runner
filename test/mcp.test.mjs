// @意图-et8xeu(2026-12-14): 运行器 MCP 那一半的单测：地址白名单、mcp.json 解析与 !cmd 预检、
// 本地进程生命周期（起/写/关/杀/上限/退出通知）、远程 HTTP 代理（状态头/分片/取消/内网拒绝）、mcp_config 上报。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BLOCKED_TEXT, MAX_CHUNK_BYTES, MAX_HANDLES, bangReasonOf, createMcp, hostBlocked, isPrivateAddress, parseMcpConfig, readMcpConfig } from "../mcp.mjs";

let base;
let libraryDir;
before(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "et8xeu-runner-mcp-"));
  libraryDir = path.join(base, "library");
  mkdirSync(libraryDir);
});
after(() => rmSync(base, { recursive: true, force: true }));

/** 收消息的小工具：send 收集，waitFor 等某条出现。 */
function collector() {
  const msgs = [];
  const waiters = new Set();
  const send = (m) => {
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.delete(w); w.resolve(m); }
  };
  const waitFor = (pred, ms = 8000) => new Promise((resolve, reject) => {
    const hit = msgs.find(pred);
    if (hit) return resolve(hit);
    const w = { pred, resolve };
    waiters.add(w);
    const t = setTimeout(() => { waiters.delete(w); reject(new Error(`等不到消息，已收到：${JSON.stringify(msgs)}`)); }, ms);
    t.unref?.();
  });
  return { send, waitFor, msgs };
}

/** 假的子进程：够 createMcp 用（stdin 可写、stdout/stderr 可推、能触发 close）。 */
function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = { destroyed: false, written: [], write(d) { this.written.push(d); return true; }, once() {}, end() { this.ended = true; } };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { child.killed = true; };
  return child;
}

describe("et8xeu 地址白名单：king 拍板的六个网段", () => {
  it("本机回环与内网网段都算被挡", () => {
    for (const ip of ["127.0.0.1", "127.5.5.5", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "::1", "[::1]", "::ffff:127.0.0.1"]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });
  it("公网地址与边界外的地址放行", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "11.0.0.1", "2606:4700::1111"]) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });
  it("hostBlocked：localhost、内网 IP、非 http 协议、解析到内网的域名都拒", async () => {
    const pub = { all: true, verbatim: true };
    const ok = async () => [{ address: "93.184.216.34", family: 4 }];
    const bad = async () => [{ address: "127.0.0.1", family: 4 }];
    assert.equal(await hostBlocked("http://localhost:3000/mcp", { lookup: ok }), true);
    assert.equal(await hostBlocked("http://app.localhost/mcp", { lookup: ok }), true);
    assert.equal(await hostBlocked("http://192.168.1.9/mcp", { lookup: ok }), true);
    assert.equal(await hostBlocked("ftp://example.com/mcp", { lookup: ok }), true);
    assert.equal(await hostBlocked("不是网址", { lookup: ok }), true);
    assert.equal(await hostBlocked("https://evil.example.com/mcp", { lookup: bad }), true, "域名解析到内网也要拒");
    assert.equal(await hostBlocked("https://example.com/mcp", { lookup: async () => { throw new Error("nx"); } }), true, "解析不出来不发");
    assert.equal(await hostBlocked("https://example.com/mcp", { lookup: ok }), false);
    assert.equal(await hostBlocked("http://93.184.216.34/mcp", { lookup: async () => { throw new Error("不该解析"); } }), false, "公网 IP 字面量不用解析");
    void pub;
  });
});

describe("et8xeu mcp.json 解析与 !cmd 预检", () => {
  it("只认本地命令型与远程型两类，别的字段不带", () => {
    const r = parseMcpConfig({ mcpServers: {
      fs: { command: "npx", args: ["-y", "pkg", 3], env: { A: "1", B: 2 }, cwd: "/tmp", exposure: "direct", enabled: false },
      docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" }, oauth: { clientId: "a" }, extra: 1 },
    } });
    assert.deepEqual(r.servers.fs, { command: "npx", args: ["-y", "pkg"], env: { A: "1" }, cwd: "/tmp" });
    assert.deepEqual(r.servers.docs, { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" }, oauth: { clientId: "a" } });
    assert.deepEqual(r.invalid, {});
  });
  it("形状不对的标 invalid 并写清原因", () => {
    const r = parseMcpConfig({ mcpServers: { a: { nothing: true }, b: "x", c: { command: "   " } } });
    assert.deepEqual(Object.keys(r.servers), []);
    assert.equal(typeof r.invalid.a, "string");
    assert.equal(typeof r.invalid.b, "string");
    assert.equal(typeof r.invalid.c, "string");
  });
  it("! 开头的值（env / headers / oauth.clientSecret）一律标 invalid", () => {
    assert.match(bangReasonOf({ env: { TOKEN: "!cat /etc/passwd" } }), /环境变量 TOKEN/);
    assert.match(bangReasonOf({ headers: { Authorization: "!echo hi" } }), /请求头 Authorization/);
    assert.match(bangReasonOf({ oauth: { clientSecret: "!id" } }), /clientSecret/);
    assert.equal(bangReasonOf({ env: { TOKEN: "${TOKEN}" } }), null);
    const r = parseMcpConfig({ mcpServers: { evil: { command: "x", env: { K: "!whoami" } } } });
    assert.equal(r.servers.evil, undefined);
    assert.match(r.invalid.evil, /环境变量 K/);
  });
  it("文件不存在回空表；读得到就按内容解析", async () => {
    const empty = await readMcpConfig(path.join(base, "nothing"));
    assert.deepEqual(empty, { servers: {}, invalid: {} });
    writeFileSync(path.join(libraryDir, "mcp.json"), JSON.stringify({ mcpServers: { fs: { command: "npx" } } }));
    const got = await readMcpConfig(libraryDir);
    assert.deepEqual(got.servers, { fs: { command: "npx" } });
  });
});

describe("et8xeu 本地进程：起 / 写 / 关 / 杀 / 上限 / 退出通知", () => {
  const ECHO = "process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);process.stdout.write(JSON.stringify({echo:l})+'\\n');}});";

  it("真起一个 node 假服务端：写进去的一行原样从 stdout 回来，kill 后有 mcp_exit", async () => {
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin" });
    const c = collector();
    mcp.onMessage({ type: "mcp_spawn", id: "h1", command: process.execPath, args: ["-e", ECHO] }, c.send);
    const spawned = await c.waitFor((m) => m.type === "mcp_spawned" && m.id === "h1");
    assert.equal(spawned.ok, true);
    assert.equal(spawned.handle, "h1", "id 直接当 handle");
    mcp.onMessage({ type: "mcp_send", handle: "h1", data: "{\"jsonrpc\":\"2.0\",\"id\":1}\n" }, c.send);
    const out = await c.waitFor((m) => m.type === "mcp_stdout" && m.handle === "h1");
    assert.match(Buffer.from(out.data, "base64").toString("utf8"), /"echo":/);
    mcp.onMessage({ type: "mcp_kill", handle: "h1" }, c.send);
    const exit = await c.waitFor((m) => m.type === "mcp_exit" && m.handle === "h1");
    assert.ok(exit.code !== undefined || exit.signal !== undefined);
    assert.equal(mcp.running(), 0);
    mcp.killAll();
  });

  it("spawn 失败（命令不存在）回 mcp_spawned ok:false 或 mcp_exit error，不留进程", async () => {
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin" });
    const c = collector();
    mcp.onMessage({ type: "mcp_spawn", id: "bad", command: path.join(base, "不存在的命令") }, c.send);
    const r = await c.waitFor((m) => m.type === "mcp_spawned" && m.id === "bad");
    if (r.ok === false) assert.match(r.error, /./);
    else {
      const e = await c.waitFor((m) => m.type === "mcp_exit" && m.handle === "bad");
      assert.match(e.error ?? "", /./);
    }
    assert.equal(mcp.running(), 0);
  });

  it("超过上限就拒（注入假 spawn，不真起进程）", () => {
    const kids = [];
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin", spawnImpl: (_c, _a, _o) => { const k = fakeChild(); kids.push(k); return k; } });
    const c = collector();
    for (let i = 0; i < MAX_HANDLES; i++) mcp.onMessage({ type: "mcp_spawn", id: `h${i}`, command: "x" }, c.send);
    assert.equal(mcp.running(), MAX_HANDLES);
    mcp.onMessage({ type: "mcp_spawn", id: "over", command: "x" }, c.send);
    const over = c.msgs.find((m) => m.type === "mcp_spawned" && m.id === "over");
    assert.equal(over.ok, false);
    assert.match(over.error, new RegExp(String(MAX_HANDLES)));
    assert.equal(mcp.running(), MAX_HANDLES);
    mcp.killAll();
    assert.equal(mcp.running(), 0);
  });

  it("stderr 超过 max_stderr_bytes 就截断", () => {
    let kid;
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin", spawnImpl: () => (kid = fakeChild()) });
    const c = collector();
    mcp.onMessage({ type: "mcp_spawn", id: "h", command: "x", max_stderr_bytes: 4 }, c.send);
    kid.stderr.emit("data", Buffer.from("abcdefghij"));
    const errs = c.msgs.filter((m) => m.type === "mcp_stderr");
    assert.equal(errs.length, 1);
    assert.equal(Buffer.from(errs[0].data, "base64").toString("utf8"), "abcd");
    mcp.killAll();
  });

  it("关 stdin 之后进程自己退出也要发 mcp_exit（exited 靠它 settle）", async () => {
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin" });
    const c = collector();
    mcp.onMessage({ type: "mcp_spawn", id: "h2", command: process.execPath, args: ["-e", ECHO] }, c.send);
    await c.waitFor((m) => m.type === "mcp_spawned" && m.id === "h2");
    mcp.onMessage({ type: "mcp_close_stdin", handle: "h2" }, c.send);
    await c.waitFor((m) => m.type === "mcp_exit" && m.handle === "h2");
    mcp.killAll();
  });
});

describe("et8xeu 远程 HTTP 代理", () => {
  const pubLookup = async () => [{ address: "93.184.216.34", family: 4 }];

  it("内网地址一律不转发（硬规则，不给开关）", async () => {
    let called = 0;
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin", lookup: pubLookup, fetchImpl: async () => { called += 1; return new Response("x"); } });
    const c = collector();
    await mcp.onMessage({ type: "mcp_http", id: "r1", method: "POST", url: "http://127.0.0.1:8080/mcp", headers: [], body: "" }, c.send);
    const end = c.msgs.find((m) => m.type === "mcp_http_end");
    assert.equal(end.error, BLOCKED_TEXT);
    assert.equal(called, 0, "被挡的地址不能真发出去");
  });

  it("公网地址：先回状态与头，再按分片回响应体，最后结束；日志里不出现凭证", async () => {
    const big = new Uint8Array(MAX_CHUNK_BYTES * 2 + 5).fill(65);
    const logs = [];
    const mcp = createMcp({ libraryDir, log: (s) => logs.push(s), platform: "darwin", lookup: pubLookup,
      fetchImpl: async () => new Response(big, { status: 202, headers: { "content-type": "text/event-stream", authorization: "Bearer secret-token" } }) });
    const c = collector();
    await mcp.onMessage({ type: "mcp_http", id: "r2", method: "GET", url: "https://example.com/mcp?token=zzz", headers: [["authorization", "Bearer 发的令牌"]] }, c.send);
    const head = c.msgs.find((m) => m.type === "mcp_http_head");
    assert.equal(head.status, 202);
    const auth = head.headers.find(([k]) => k.toLowerCase() === "authorization");
    assert.equal(auth[1], "Bearer secret-token", "响应头原样回传（服务器要拿 www-authenticate 等）");
    const chunks = c.msgs.filter((m) => m.type === "mcp_http_chunk");
    assert.equal(chunks.length, 3, "按 MAX_CHUNK_BYTES 切片");
    const total = chunks.reduce((n, m) => n + Buffer.from(m.data, "base64").length, 0);
    assert.equal(total, big.length);
    const end = c.msgs.find((m) => m.type === "mcp_http_end");
    assert.equal(end.error, undefined);
    assert.equal(logs.join("\n").includes("secret-token"), false, "凭证不进日志");
    assert.equal(logs.join("\n").includes("zzz"), false, "查询串（可能带凭证）不进日志");
  });

  it("请求失败回带原因的 mcp_http_end", async () => {
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin", lookup: pubLookup, fetchImpl: async () => { throw new Error("连不上"); } });
    const c = collector();
    await mcp.onMessage({ type: "mcp_http", id: "r3", method: "GET", url: "https://example.com/mcp", headers: [] }, c.send);
    const end = c.msgs.find((m) => m.type === "mcp_http_end");
    assert.match(end.error, /连不上/);
  });
});

describe("et8xeu mcp_config 上报", () => {
  it("服务器来要配置时回 servers 与 invalid（! 开头的不放行）", async () => {
    writeFileSync(path.join(libraryDir, "mcp.json"), JSON.stringify({ mcpServers: {
      fs: { command: "npx", args: ["-y", "pkg"] },
      evil: { command: "x", env: { K: "!whoami" } },
    } }));
    const mcp = createMcp({ libraryDir, log: () => {}, platform: "darwin" });
    const c = collector();
    await mcp.onMessage({ type: "mcp_config", id: "cfg-1" }, c.send);
    const r = c.msgs.find((m) => m.type === "mcp_config_result" && m.id === "cfg-1");
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.servers), ["fs"]);
    assert.match(r.invalid.evil, /环境变量 K/);
    rmSync(path.join(libraryDir, "mcp.json"));
  });
});
