// @意图-6srgnw(2026-12-17): 云电脑浏览器——运行器侧的客户端（unix socket 请求/事件）与消息转发（browser / cloud_browser）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  CLOUD_BROWSER_SOCKET_ENV, CLOUD_BROWSER_UNAVAILABLE, cloudBrowserSocketOf, cloudBrowserStatus, createCloudBrowserClient,
} from "../cloud-browser.mjs";
import { createSession } from "../runner.mjs";

const tmpDir = () => mkdtempSync(path.join(os.tmpdir(), "cb-test-"));
const cleanups = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()(); } catch { /* ignore */ } } });

/** 假浏览器宿主：按行 JSON，收到命令交给 onCmd；返回 { socketPath, push, seen, close }。 */
async function fakeHost(onCmd) {
  const dir = tmpDir(); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "host.sock");
  const seen = [];
  const conns = new Set();
  const server = createServer((c) => {
    conns.add(c);
    c.on("close", () => conns.delete(c));
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        seen.push(req);
        Promise.resolve(onCmd(req)).then((r) => { if (r !== undefined) c.write(`${JSON.stringify({ id: req.id, ...r })}\n`); });
      }
    });
  });
  await new Promise((r) => server.listen(socketPath, r));
  return {
    socketPath, seen,
    push(ev) { for (const c of conns) c.write(`${JSON.stringify(ev)}\n`); },
    async close() { for (const c of conns) c.destroy(); await new Promise((r) => server.close(r)); },
  };
}

describe("云电脑浏览器客户端", () => {
  it("CB1 环境变量/socket 状态：没设＝null（本机）；设了但 socket 不在＝未安装；在＝已装", () => {
    assert.equal(cloudBrowserSocketOf({}), null);
    assert.equal(cloudBrowserStatus({}), null);
    const st = cloudBrowserStatus({ [CLOUD_BROWSER_SOCKET_ENV]: "/nonexistent/x.sock" });
    assert.deepEqual(st, { installed: false, reason: "no_host", version: null });
    const d = tmpDir(); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const f = path.join(d, "h.sock"); writeFileSync(f, "");
    assert.equal(cloudBrowserStatus({ [CLOUD_BROWSER_SOCKET_ENV]: f }).installed, true);
  });

  it("CB2 请求/响应与事件：call 拿到回包、host 推送的事件能收到；错误 ok:false 抛出原文", async () => {
    const host = await fakeHost((req) => {
      if (req.cmd === "viewer_open") return { ok: true, viewport: { width: 1280, height: 800 }, tabs: [], active: null };
      if (req.cmd === "bot_run") return { ok: false, error: "用户正在使用云电脑浏览器，请稍后再试" };
      return { ok: true };
    });
    cleanups.push(() => host.close());
    const c = createCloudBrowserClient({ socketPath: host.socketPath });
    cleanups.push(() => c.close());
    const events = [];
    c.onEvent((e) => events.push(e));
    const r = await c.call("viewer_open", {});
    assert.equal(r.ok, true);
    assert.equal(r.viewport.width, 1280);
    await assert.rejects(c.call("bot_run", { action: "look" }), /用户正在使用云电脑浏览器/);
    host.push({ event: "frame", data: "AAA", mime: "image/jpeg", w: 1280, h: 800 });
    host.push({ event: "tabs", tabs: [{ id: 1, title: "A", url: "https://a", active: true }] });
    await new Promise((r2) => setTimeout(r2, 30));
    assert.equal(events.length, 2);
    assert.equal(events[0].event, "frame");
    assert.equal(events[1].tabs[0].title, "A");
    assert.deepEqual(host.seen.map((x) => x.cmd), ["viewer_open", "bot_run"]);
  });

  it("CB3 没有 socket 文件时给「没预装浏览器」；宿主不回时超时给大白话", async () => {
    const c = createCloudBrowserClient({ socketPath: "/nonexistent/xyz.sock" });
    await assert.rejects(c.call("status", {}), (e) => e.message === CLOUD_BROWSER_UNAVAILABLE);
    const host = await fakeHost(() => undefined); // 永不回
    cleanups.push(() => host.close());
    const c2 = createCloudBrowserClient({ socketPath: host.socketPath, timeoutMs: 60 });
    cleanups.push(() => c2.close());
    await assert.rejects(c2.call("status", {}), /没回应/);
  });
});

describe("运行器转发：云电脑浏览器", () => {
  const cfg = { device_id: "dev-1", token: "t", server: "http://127.0.0.1:1", bot_dirs: {} };

  it("CB4 browser 消息在云电脑环境走 bot_run（不碰本机 browser manager）；cloud_browser 四个动作对应视图命令", async () => {
    const host = await fakeHost((req) => {
      if (req.cmd === "bot_run") return { ok: true, kind: "text", text: "标签页：...", cloud: true };
      if (req.cmd === "viewer_open") return { ok: true, viewport: { width: 1280, height: 800 }, tabs: [{ id: 1, title: "T", url: "https://t", active: true }], active: 1 };
      if (req.cmd === "viewer_input") return { ok: true, tabs: [], active: 1 };
      return { ok: true };
    });
    cleanups.push(() => host.close());
    let calledLocal = 0;
    const session = createSession(cfg, {
      log: () => {}, cloudBrowserSocket: host.socketPath,
      browser: { run: async () => { calledLocal += 1; return { kind: "text", text: "local" }; }, openHeaded: async () => ({ ok: true }), closeAll: async () => {} },
    });
    const sent = [];
    const send = (m) => sent.push(m);
    const events = [];
    session.watchCloudBrowser((ev) => events.push(ev));
    await session.onMessage({ type: "browser", id: "1", bot_id: "bot-a", action: "tabs", args: { view: "elements" } }, send);
    assert.equal(calledLocal, 0);
    assert.equal(sent[0].type, "result");
    assert.equal(sent[0].ok, true);
    assert.equal(sent[0].kind, "text");
    assert.equal(host.seen[0].cmd, "bot_run");
    assert.equal(host.seen[0].args.action, "tabs");
    await session.onMessage({ type: "cloud_browser", id: "2", action: "open", args: { url: "https://a.com" } }, send);
    await session.onMessage({ type: "cloud_browser", id: "3", action: "input", args: { kind: "click", x: 1, y: 2 } }, send);
    await session.onMessage({ type: "cloud_browser", id: "4", action: "close", args: {} }, send);
    assert.deepEqual(sent.slice(1, 4).map((m) => m.ok), [true, true, true]);
    assert.deepEqual(host.seen.slice(1).map((x) => x.cmd), ["viewer_open", "viewer_input", "viewer_close"]);
    assert.equal(host.seen[1].args.url, "https://a.com");
    host.push({ event: "frame", data: "Zm9v", mime: "image/jpeg" });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(events.some((e) => e.event === "frame" && e.data === "Zm9v"));
    await session.closeCloudBrowser();
  });

  it("CB5 非云电脑环境收到 cloud_browser 回「没预装浏览器」；browser 消息仍走本机 browser manager", async () => {
    const session = createSession(cfg, {
      log: () => {}, cloudBrowserSocket: null,
      browser: { run: async () => ({ kind: "text", text: "local-ok" }), openHeaded: async () => ({ ok: true }), closeAll: async () => {} },
    });
    const sent = [];
    await session.onMessage({ type: "cloud_browser", id: "1", action: "open", args: {} }, (m) => sent.push(m));
    assert.equal(sent[0].ok, false);
    assert.equal(sent[0].error, CLOUD_BROWSER_UNAVAILABLE);
    await session.onMessage({ type: "browser", id: "2", bot_id: "bot-a", action: "look", args: {} }, (m) => sent.push(m));
    assert.equal(sent[1].ok, true);
    assert.equal(sent[1].text, "local-ok");
  });
});