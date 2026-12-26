// @意图-ynht6j(2026-12-24): 云电脑浏览器宿主录像动作单测（不依赖真 Chromium/ffmpeg）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

// 公开仓 agent-hub-runner 只同步 agent-hub/runner，没有同仓的 cloud-pc/：文件不在就整组跳过（同 cloud-browser-host.test.mjs 先例）
const hostModule = new URL("../../cloud-pc/guest/browser-host.mjs", import.meta.url);
const skip = !existsSync(hostModule);
const tmpDirs = [];
afterEach(() => { while (tmpDirs.length) { try { rmSync(tmpDirs.pop(), { recursive: true, force: true }); } catch { /* ignore */ } } });

function fakePage() {
  const ctx = {
    pages: () => [page],
    on: () => {},
    close: async () => {},
    newPage: async () => page,
  };
  const page = {
    isClosed: () => false, on: () => {}, url: () => "about:blank", title: async () => "t",
    context: () => ctx,
    goto: async () => {}, waitForLoadState: async () => {},
    mouse: { click: async () => {}, move: async () => {}, wheel: async () => {} },
    keyboard: { press: async () => {}, type: async () => {}, insertText: async () => {} },
    getByText: () => ({ first: () => ({ waitFor: async () => {} }) }),
    bringToFront: async () => {}, close: async () => {},
  };
  return { page, ctx };
}

async function makeHost() {
  const { createBrowserHost } = await import(hostModule.href);
  const dir = mkdtempSync(path.join(os.tmpdir(), "cb-rec-"));
  tmpDirs.push(dir);
  const { page, ctx } = fakePage();
  const pw = { chromium: { launchPersistentContext: async () => ctx } };
  const starts = [];
  const instances = [];
  const recorderLoader = async () => ({
    DEFAULT_RECORD_FPS: 10, DEFAULT_RECORD_MAX_SECONDS: 60, MAX_RECORD_SECONDS: 180,
    createCdpRecorder: (opts) => {
      const rec = {
        ...opts, started: false, stopped: 0, finished: false,
        isFinished: () => rec.finished,
        refreshPointer: async () => {},
        async start() { rec.started = true; starts.push(opts); return { kind: "text", text: `已开始录制当前标签页（最长 ${opts.maxSeconds} 秒）。完成后调用 record_stop。`, path: opts.output }; },
        async stop() { rec.stopped += 1; rec.finished = true; return { kind: "text", text: `录像已保存：${opts.output}`, path: opts.output }; },
      };
      instances.push(rec);
      return rec;
    },
  });
  const recordingsDir = path.join(dir, "recordings");
  const host = createBrowserHost({
    socketPath: path.join(dir, "host.sock"), pw, dataDir: path.join(dir, "data"), recordingsDir,
    recorderLoader, headless: true, idleMs: 60_000, frameIntervalMs: 1000, log: () => {},
  });
  return { host, dir, recordingsDir, starts, instances, page, ctx };
}

describe("云电脑浏览器宿主录像", { skip }, () => {
  it("CR1 record_start 默认按 bot 分目录、默认 10fps/60s；record_stop 重复幂等；录制中禁切标签页", async () => {
    const { host, recordingsDir, starts, instances } = await makeHost();
    const started = await host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: {} });
    assert.equal(started.kind, "text");
    assert.ok(started.path.startsWith(path.join(recordingsDir, "bot-a") + path.sep));
    assert.ok(started.path.endsWith(".mp4"));
    assert.deepEqual({ fps: starts[0].fps, maxSeconds: starts[0].maxSeconds }, { fps: 10, maxSeconds: 60 });
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: {} }), /正在录像/);
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "tab", args: { index: 0 } }), /正在录制当前标签页/);
    const stopped = await host.handle("bot_run", { bot_id: "bot-a", action: "record_stop", args: {} });
    assert.equal(stopped.path, started.path);
    const again = await host.handle("bot_run", { bot_id: "bot-a", action: "record_stop", args: {} });
    assert.equal(again.path, started.path);
    assert.equal(instances[0].stopped, 2); // 幂等返回同一个已结束结果
    await host.closeBrowser("shutdown");
  });

  it("CR2 path 校验、fps/max_seconds 校验、按 bot 分目录；关闭浏览器先收尾", async () => {
    const { host, dir, starts, instances } = await makeHost();
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: { path: "relative.mp4" } }), /绝对路径/);
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: { path: "/tmp/x.webm" } }), /\.mp4/);
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: { fps: 0 } }), /fps/);
    await assert.rejects(host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: { max_seconds: 181 } }), /max_seconds/);
    const out = path.join(dir, "custom.mp4");
    const started = await host.handle("bot_run", { bot_id: "bot-a", action: "record_start", args: { path: out, fps: 5, max_seconds: 20, show_cursor: true } });
    assert.equal(started.path, out);
    assert.deepEqual({ fps: starts[0].fps, maxSeconds: starts[0].maxSeconds, showCursor: starts[0].showCursor }, { fps: 5, maxSeconds: 20, showCursor: true });
    await host.handle("bot_run", { bot_id: "bot-a", action: "close", args: {} });
    assert.equal(instances[0].stopped, 1);
  });
});
