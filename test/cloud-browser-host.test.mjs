// @意图-6srgnw(2026-12-17): 云电脑浏览器宿主（cloud-pc/guest/browser-host.mjs）真 Chromium 冒烟。
// 需要本机装过 bot 浏览器（R729_BROWSER_HOME=<装过 browser install 的 AGENT_RUNNER_HOME>）；没设就跳过。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCloudBrowserClient } from "../cloud-browser.mjs";

// 公开仓 agent-hub-runner 只同步 agent-hub/runner，没有同仓的 cloud-pc/：文件不在就整组跳过（别在顶层静态 import）
const hostModule = new URL("../../cloud-pc/guest/browser-host.mjs", import.meta.url);
const home = process.env.R729_BROWSER_HOME;
const skip = !existsSync(hostModule) || !home || !existsSync(path.join(home, "browser/node_modules/playwright-core/package.json")) || !existsSync(path.join(home, "browsers"));

describe("云电脑浏览器宿主（真 Chromium，headless 代替 Xvfb）", { skip }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "cb-host-"));
  const pwDir = path.join(tmp, "pw");
  const dataDir = path.join(tmp, "data");
  const recordingsDir = path.join(tmp, "recordings");
  const socketPath = path.join(tmp, "host.sock");
  let createBrowserHost;
  let host;
  let handle;
  let client;
  let http;
  let base;
  const events = [];
  const waitFor = async (pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error("等待超时");
  };
  const strip = (r) => { const { id: _i, ok: _o, ...rest } = r; return rest; };

  before(async () => {
    const { mkdirSync } = await import("node:fs");
    ({ createBrowserHost } = await import(hostModule.href));
    mkdirSync(pwDir, { recursive: true });
    symlinkSync(path.join(home, "browser/node_modules"), path.join(pwDir, "node_modules"));
    symlinkSync(path.join(home, "browsers"), path.join(pwDir, "browsers"));
    http = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "cbtest=yes; Path=/; Max-Age=3600" });
      if (req.url === "/set") return res.end("<title>set</title><body><h1>SET-PAGE</h1><button id='b'>btn</button></body>");
      if (req.url === "/check") return res.end(`<title>check</title><body><h1>COOKIE-HAS=${String(req.headers.cookie || "").includes("cbtest=yes")}</h1></body>`);
      res.end("<title>home</title><body>HOME</body>");
    });
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${http.address().port}`;
    host = createBrowserHost({ socketPath, pwDir, dataDir, recordingsDir, headless: true, idleMs: 300, frameIntervalMs: 10, log: () => {} });
    handle = await host.start();
    client = createCloudBrowserClient({ socketPath });
    client.onEvent((e) => events.push(e));
  });

  after(async () => {
    try { client?.close(); } catch { /* ignore */ }
    try { await handle?.close(); } catch { /* ignore */ }
    try { await new Promise((r) => http?.close(r)); } catch { /* ignore */ }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("CBH1 status、viewer_open 拿标签页、frameSnapshot 推一帧", async () => {
    assert.equal((await client.call("status", {})).installed, true);
    const r = await client.call("viewer_open", { url: `${base}/set` });
    assert.equal(r.ok, true);
    assert.equal(r.viewport.width, 1280);
    assert.equal(r.tabs.length, 1);
    assert.equal(r.tabs[0].title, "set");
    await client.call("viewer_input", { kind: "frameSnapshot" });
    await waitFor(() => events.some((e) => e.event === "frame" && typeof e.data === "string" && e.data.length > 100));
    assert.ok(events.some((e) => e.event === "frame"));
  });

  it("CBH2 输入：点击聚焦输入框→insertText 中文+英文；关窗后 bot look 读到值；同一时间一方在用", async () => {
    // 先在 viewer 里打开一个带输入框的 data 页面（固定坐标左上角，好点）
    const html = encodeURIComponent("<title>form</title><body style='margin:0'><input id=i style='position:fixed;left:0;top:0;width:300px;height:60px'></body>");
    await client.call("viewer_input", { kind: "navigate", url: `data:text/html,${html}` });
    await client.call("viewer_input", { kind: "click", x: 50, y: 30 });
    await client.call("viewer_input", { kind: "insertText", text: "你好abc" });
    // 窗口开着时 bot 不能用
    await assert.rejects(client.call("bot_run", { action: "look", args: { view: "elements" } }, { timeoutMs: 5000 }), /用户正在使用云电脑浏览器/);
    await client.call("viewer_close", {});
    const look = await client.call("bot_run", { action: "look", args: { view: "elements" } });
    assert.equal(look.cloud, true);
    assert.match(strip(look).text, /值="你好abc"/);
  });

  it("CBH3 多标签（bot 与用户窗口都能看清/切换/开关）", async () => {
    const before = await client.call("tabs", {});
    assert.equal(before.tabs.length, 1);
    await client.call("viewer_open", {});
    const tn = await client.call("viewer_input", { kind: "tab_new", url: `${base}/check` });
    assert.equal(tn.tabs.length, 2);
    const firstId = tn.tabs.find((t) => !t.active).id;
    const sw = await client.call("viewer_input", { kind: "tab_switch", id: firstId });
    assert.equal(sw.active, firstId);
    const cl = await client.call("viewer_input", { kind: "tab_close", id: tn.tabs.find((t) => t.active).id });
    assert.equal(cl.tabs.length, 1);
    await client.call("viewer_close", {});
    const text = await client.call("bot_run", { action: "tabs", args: {} });
    assert.match(text.text, /标签页（共 1 个/);
    // @意图-6srgnw(2026-12-17) R975: bot 看的编号是 0 起序号（和 tab / tab_close 的 index 一致），不是内部 tab id
    assert.match(text.text, /\[0\]（当前）/);
    const nt = await client.call("bot_run", { action: "tab_new", args: { url: `${base}/check`, view: "elements" } });
    assert.equal(nt.kind, "elements");
    assert.equal((await client.call("tabs", {})).tabs.length, 2);
    const two = await client.call("bot_run", { action: "tabs", args: {} });
    assert.match(two.text, /\[0\][\s\S]*\[1\]/);
    const closed = await client.call("bot_run", { action: "tab_close", args: { index: 1, view: "elements" } });
    assert.equal(closed.kind, "elements");
    assert.equal((await client.call("tabs", {})).tabs.length, 1);
  });

  it("CBH4 登录态持久：关掉浏览器进程再开，cookie 还在（profile 在数据盘目录里）", async () => {
    const open = await client.call("bot_run", { action: "open", args: { url: `${base}/check`, view: "elements" } }, { timeoutMs: 60_000 });
    assert.match(open.text, /COOKIE-HAS=true/);
    await client.call("bot_run", { action: "close", args: {} });
    // 重开同一页面：cookie 还在
    const again = await client.call("bot_run", { action: "open", args: { url: `${base}/check`, view: "elements" } }, { timeoutMs: 60_000 });
    assert.match(again.text, /COOKIE-HAS=true/);
  });

  it("CBH5 关窗后空闲计时到点自动关进程并推 closed 事件", async () => {
    await client.call("viewer_open", {});
    await client.call("viewer_close", {});
    const n = events.length;
    await waitFor(() => events.slice(n).some((e) => e.event === "closed"), 5000);
    assert.equal(host._state.ctx, null);
  });

  it("CBH6 录像：record_start 默认按 bot 分目录；record_stop 出 MP4；录制中切标签被拒；重复 stop 幂等", async () => {
    const html = encodeURIComponent("<title>anim</title><style>@keyframes spin{to{transform:rotate(360deg)}}#x{width:80px;height:80px;background:#e11;animation:spin 1s linear infinite}</style><body style='margin:0;background:#123'><div id=x></div></body>");
    await client.call("bot_run", { bot_id: "bot-rec", action: "open", args: { url: `data:text/html,${html}`, view: "elements" } });
    const started = await client.call("bot_run", { bot_id: "bot-rec", action: "record_start", args: { fps: 5, max_seconds: 8 } });
    assert.equal(started.ok, true);
    assert.match(started.path, /bot-rec[\\/].*\.mp4$/);
    await new Promise((r) => setTimeout(r, 700));
    await assert.rejects(client.call("bot_run", { bot_id: "bot-rec", action: "tab", args: { index: 0 } }), /正在录制当前标签页/);
    const stopped = await client.call("bot_run", { bot_id: "bot-rec", action: "record_stop", args: {} });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.path, started.path);
    assert.ok(statSync(stopped.path).size > 1000);
    const again = await client.call("bot_run", { bot_id: "bot-rec", action: "record_stop", args: {} });
    assert.equal(again.path, started.path);
    await client.call("bot_run", { action: "close", args: {} });
  });
});
