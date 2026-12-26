// @意图-zze7p2(2026-12-23): 多平台（一壳多进程，king 12-23 16:25 选 B）测试：
//   平台目录/标识校验、子运行器环境与浏览器程序共用/资料隔离、pair --platform CLI、总管起停/崩溃重启/0退出不拉/新平台自动拉起/单实例锁、
//   多平台自更新只更新一次并统一换新、总管开机自启一个 plist、子运行器向总管请求升级的 IPC。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { browserPkgDir, browsersDir, profilesDir, recordingsDirFor } from "../browser.mjs";
import { autostartOffSupervisor, autostartOnSupervisor, autostartStatusSupervisor, SUPERVISOR_LABEL, supervisorLogFile, supervisorPlistPath, supervisorTaskCmdText } from "../autostart.mjs";
import { configuredPlatforms, listPlatforms, platformConfigFile, platformDirFor, platformEnvFor, platformExitReasonFile, platformLockFile, platformsRoot, readPlatformExitReason, validatePlatformId } from "../profiles.mjs";
import { main, requestSupervisorUpdate, RUNNER_VERSION } from "../runner.mjs";
import { markPlatformStopped, platformStatuses, readSupervisorLock, runSupervisor, supervisorLockPath, supervisorStatus, unmarkPlatformStopped } from "../supervisor.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, message = "等待超时", rounds = 200) => {
  for (let i = 0; i < rounds; i++) { if (fn()) return; await sleep(10); }
  throw new Error(message);
};
const cleanEnv = (home) => {
  const env = { ...process.env, AGENT_RUNNER_HOME: home, AGENT_RUNNER_LAUNCH_AGENTS: path.join(home, "LaunchAgents") };
  for (const k of ["AGENT_RUNNER_CONFIG", "AGENT_RUNNER_SHARED_HOME", "AGENT_RUNNER_PLATFORM", "AGENT_RUNNER_LAUNCHD", "AGENT_RUNNER_SUPERVISED"]) delete env[k];
  return env;
};
const withProcessEnv = async (env, fn) => {
  const keys = ["AGENT_RUNNER_HOME", "AGENT_RUNNER_CONFIG", "AGENT_RUNNER_SHARED_HOME", "AGENT_RUNNER_PLATFORM", "AGENT_RUNNER_LAUNCHD", "AGENT_RUNNER_SUPERVISED", "AGENT_RUNNER_LAUNCH_AGENTS"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return await fn(); } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
};
const writePlatform = (home, id, { server = "http://127.0.0.1:1", name = `pc-${id}` } = {}) => {
  const dir = platformDirFor(id, { AGENT_RUNNER_HOME: home });
  mkdirSync(dir, { recursive: true });
  const file = platformConfigFile(id, { AGENT_RUNNER_HOME: home });
  writeFileSync(file, `${JSON.stringify({ platform: id, server, device_id: `dev-${id}`, token: `tok-${id}`, name, bot_dirs: {} }, null, 2)}\n`, { mode: 0o600 });
  return { dir, file };
};
const fakeChild = (pid) => {
  const ee = new EventEmitter();
  ee.pid = pid;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.sent = [];
  ee.killed = [];
  ee.send = (m) => ee.sent.push(m);
  ee.unref = () => { ee.unrefCalled = true; };
  ee.kill = (sig = "SIGTERM") => {
    ee.killed.push(sig);
    ee.signalCode = sig;
    queueMicrotask(() => ee.emit("exit", null, sig));
    return true;
  };
  return ee;
};

describe("意图-zze7p2 多平台平台档案与隔离", () => {
  let base;
  before(() => { base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zze7p2-prof-"))); });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("M1 平台标识校验：只收字母数字开头、字母数字点下划线横线，最长 40；拒绝空/斜杠/..", () => {
    assert.equal(validatePlatformId("dev"), "dev");
    assert.equal(validatePlatformId("buytoken_here-1.prod"), "buytoken_here-1.prod");
    for (const bad of ["", " dev", "a/b", "..", "a b", "-dev", ".x", "a".repeat(41), null, undefined]) assert.throws(() => validatePlatformId(bad), /平台标识不合法/);
  });

  it("M2 平台环境与目录隔离：两平台 home/config/library/edits/browser-profiles/recordings/logs 各自不同；浏览器程序本体共用根 home", () => {
    const home = path.join(base, "home");
    const env = cleanEnv(home);
    const dev = platformEnvFor("dev", env);
    const self = platformEnvFor("self", env);
    assert.equal(dev.AGENT_RUNNER_HOME, path.join(home, "platforms", "dev"));
    assert.equal(dev.AGENT_RUNNER_CONFIG, path.join(home, "platforms", "dev", "config.json"));
    assert.equal(dev.AGENT_RUNNER_SHARED_HOME, home);
    assert.equal(dev.AGENT_RUNNER_PLATFORM, "dev");
    assert.notEqual(dev.AGENT_RUNNER_HOME, self.AGENT_RUNNER_HOME);
    assert.notEqual(dev.AGENT_RUNNER_CONFIG, self.AGENT_RUNNER_CONFIG);
    assert.equal(platformLockFile("dev", env), `${platformConfigFile("dev", env)}.lock`);
    // 每个平台自己的 home 里的资料路径互不相同
    assert.notEqual(path.join(dev.AGENT_RUNNER_HOME, "library"), path.join(self.AGENT_RUNNER_HOME, "library"));
    assert.equal(profilesDir(dev), path.join(home, "platforms", "dev", "browser-profiles"));
    assert.equal(profilesDir(self), path.join(home, "platforms", "self", "browser-profiles"));
    assert.equal(recordingsDirFor("bot1", dev), path.join(home, "platforms", "dev", "recordings", "bot1"));
    assert.equal(recordingsDirFor("bot1", self), path.join(home, "platforms", "self", "recordings", "bot1"));
    // 浏览器程序本体共用根 home 一份
    assert.equal(browserPkgDir(dev), path.join(home, "browser"));
    assert.equal(browserPkgDir(self), path.join(home, "browser"));
    assert.equal(browsersDir(dev), path.join(home, "browsers"));
    // 旧单平台：不设 SHARED_HOME 时仍就是 runnerHome 本身
    assert.equal(browserPkgDir(env), path.join(home, "browser"));
    assert.equal(profilesDir(env), path.join(home, "browser-profiles"));
    assert.equal(platformsRoot(env), path.join(home, "platforms"));
  });

  it("M3 listPlatforms/configuredPlatforms：列出未配目录与已配平台、脱敏不含 token", () => {
    const home = path.join(base, "list");
    const env = cleanEnv(home);
    mkdirSync(path.join(home, "platforms", "unpaired"), { recursive: true });
    writePlatform(home, "dev", { server: "http://dev.example" });
    const all = listPlatforms(env);
    assert.deepEqual(all.map((p) => [p.id, p.configured]), [["dev", true], ["unpaired", false]]);
    assert.deepEqual(configuredPlatforms(env).map((p) => p.id), ["dev"]);
    assert.equal(all[0].server, "http://dev.example");
    assert.equal("token" in all[0], false);
    assert.equal(JSON.stringify(all).includes("tok-dev"), false);
  });
});

describe("意图-zze7p2 多平台 CLI：pair --platform / set-dir / status / platforms", () => {
  let base, srv, server, pairCalls = 0;
  before(async () => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zze7p2-cli-")));
    srv = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += String(d); });
      req.on("end", () => {
        pairCalls += 1;
        const { code } = JSON.parse(body || "{}");
        const platform = code === "C1" ? "dev" : code === "C2" ? "self" : code === "C3" ? "dev" : undefined;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ device_id: `dev-${pairCalls}`, token: `tok-${pairCalls}`, ...(platform ? { platform } : {}) }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    server = `http://127.0.0.1:${srv.address().port}`;
  });
  after(async () => { await new Promise((r) => srv.close(r)); rmSync(base, { recursive: true, force: true }); });

  it("C1 pair 按服务器响应 platform 自动建档案：写进 platforms/dev/config.json、带 platform 字段、权限 600、不碰根 config；同平台换服务器仍要 --replace；pair --platform 已不接受", async () => {
    const home = path.join(base, "c1");
    const env = cleanEnv(home);
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(" "));
    try {
      await withProcessEnv(env, async () => {
        await main(["pair", `C1@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false });
        await main(["pair", `C2@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false });
      });
    } finally { console.log = orig; }
    const devFile = path.join(home, "platforms", "dev", "config.json");
    const selfFile = path.join(home, "platforms", "self", "config.json");
    assert.equal(existsSync(path.join(home, "config.json")), false);
    assert.equal(JSON.parse(readFileSync(devFile, "utf8")).platform, "dev");
    assert.equal(JSON.parse(readFileSync(devFile, "utf8")).server, server);
    assert.equal(JSON.parse(readFileSync(selfFile, "utf8")).platform, "self");
    assert.equal(statSync(devFile).mode & 0o777, 0o600);
    // 平台已存在时同平台换个服务器仍要 --replace（换 localhost 写法=另一服务器地址）
    await withProcessEnv(env, async () => {
      await assert.rejects(main(["pair", `C3@${server.replace("127.0.0.1", "localhost")}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false }), /另一台服务器/);
      await assert.rejects(main(["pair", `C1@${server}`, "--platform", "dev", "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false }), /不再接受 --platform/);
    });
  });

  it("C2 set-dir / status --platform / platforms：路由到平台自己的配置，状态列出总管与各平台（不打印 token）", async () => {
    const home = path.join(base, "c2");
    const env = cleanEnv(home);
    writePlatform(home, "dev", { server: "http://dev.example" });
    writePlatform(home, "self", { server: "http://self.example" });
    const dir = mkdtempSync(path.join(base, "botdir-"));
    const out = [];
    const orig = console.log; console.log = (...a) => out.push(a.join(" "));
    try {
      await withProcessEnv(env, async () => {
        await main(["set-dir", "bot-a", dir, "--platform", "dev"], "agent-hub-runner", { platform: "linux", tty: false });
        await main(["status", "--platform", "dev"], "agent-hub-runner", { platform: "linux" });
        await main(["platforms"], "agent-hub-runner", { platform: "linux" });
      });
    } finally { console.log = orig; }
    const cfg = JSON.parse(readFileSync(path.join(home, "platforms", "dev", "config.json"), "utf8"));
    assert.equal(cfg.bot_dirs["bot-a"], realpathSync(dir));
    const selfCfg = JSON.parse(readFileSync(path.join(home, "platforms", "self", "config.json"), "utf8"));
    assert.equal(selfCfg.bot_dirs["bot-a"], undefined);
    const text = out.join("\n");
    assert.match(text, /平台：dev/);
    assert.match(text, /服务器：http:\/\/dev\.example/);
    assert.match(text, /总管：没在跑/);
    assert.match(text, /- dev：服务器 http:\/\/dev\.example/);
    assert.match(text, /- self：服务器 http:\/\/self\.example/);
    assert.equal(text.includes("tok-dev"), false);
    assert.equal(text.includes("tok-self"), false);
  });

  it("C3 stop --platform 写停用标记、start --platform 清标记；总管不在跑时 status 显示已停用", async () => {
    const home = path.join(base, "c3");
    const env = cleanEnv(home);
    writePlatform(home, "dev");
    const out = [];
    const orig = console.log; console.log = (...a) => out.push(a.join(" "));
    try {
      await withProcessEnv(env, async () => {
        await main(["stop", "--platform", "dev"], "agent-hub-runner", { platform: "linux" });
        await main(["status", "--platform", "dev"], "agent-hub-runner", { platform: "linux" });
      });
      assert.equal(existsSync(path.join(home, "platforms", "dev", ".stopped")), true);
      assert.match(out.join("\n"), /已手动停用/);
      // 总管在跑时 start --platform 只清停用标记、交给总管自动拉起（模拟一个活着的总管锁，不真起连接）
      writeFileSync(supervisorLockPath(env), `${JSON.stringify({ pid: process.pid, version: RUNNER_VERSION, started_at: new Date().toISOString() })}\n`);
      try {
        await withProcessEnv(env, async () => {
          await main(["start", "--platform", "dev"], "agent-hub-runner", { platform: "linux" });
        });
      } finally { rmSync(supervisorLockPath(env), { force: true }); }
      assert.equal(existsSync(path.join(home, "platforms", "dev", ".stopped")), false);
      assert.match(out.join("\n"), /总管在跑/);
    } finally { console.log = orig; }
  });

  it("C4 平台模式无 --platform：start 走总管、stop 停总管、autostart status 看总管自启", async () => {
    const home = path.join(base, "c4");
    const env = cleanEnv(home);
    writePlatform(home, "dev");
    const out = [];
    const orig = console.log; console.log = (...a) => out.push(a.join(" "));
    try {
      let calledOpts = null;
      await withProcessEnv(env, async () => {
        await main(["start"], "agent-hub-runner", {
          platform: "linux",
          runSupervisor: (o) => { calledOpts = o; return { alreadyRunning: true, stop: async () => {}, done: Promise.resolve("already-running") }; },
        });
        await main(["stop"], "agent-hub-runner", { platform: "linux" });
        await main(["autostart", "status"], "agent-hub-runner", { platform: "darwin", launchctl: async () => ({ code: 1, stdout: "", stderr: "" }) });
      });
      assert.ok(calledOpts, "start 没走总管");
      assert.equal(calledOpts.env.AGENT_RUNNER_HOME, home);
      assert.equal(calledOpts.runnerScript, path.join(root, "runner.mjs"));
    } finally { console.log = orig; }
    const text = out.join("\n");
    assert.match(text, /总管已经在后台跑着/);
    assert.match(text, /没有在跑的总管/);
    assert.match(text, /总管开机自启：没开/);
  });
});

describe("意图-zze7p2 总管（一壳多进程）", () => {
  let base;
  before(() => { base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zze7p2-sup-"))); });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("S1 两平台各起一个子进程：home/config/shared/logs 隔离、崩溃重启、exit 0 不拉、新平台自动拉起、stop 全停、第二个总管被锁挡", async () => {
    const home = path.join(base, "s1");
    writePlatform(home, "dev");
    writePlatform(home, "self");
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 5000;
    const spawnFn = (cmd, args, opts) => {
      const child = fakeChild(nextPid++);
      calls.push({ cmd, args, opts, child });
      return child;
    };
    const sup = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 15, restartBaseMs: 5, restartMaxMs: 20, log: () => {} });
    await until(() => calls.length === 2, "没有起两个平台子进程");
    assert.equal(calls[0].args[0], "/fake/runner.mjs");
    assert.equal(calls[0].args[1], "start");
    assert.equal(calls[0].cmd, process.execPath);
    const byHome = Object.fromEntries(calls.map((c) => [c.opts.env.AGENT_RUNNER_HOME, c]));
    const devCall = byHome[path.join(home, "platforms", "dev")];
    const selfCall = byHome[path.join(home, "platforms", "self")];
    assert.ok(devCall && selfCall);
    for (const [call, id] of [[devCall, "dev"], [selfCall, "self"]]) {
      assert.equal(call.opts.env.AGENT_RUNNER_CONFIG, path.join(home, "platforms", id, "config.json"));
      assert.equal(call.opts.env.AGENT_RUNNER_SHARED_HOME, home);
      assert.equal(call.opts.env.AGENT_RUNNER_PLATFORM, id);
      assert.equal(call.opts.env.AGENT_RUNNER_LAUNCHD, "1");
      assert.equal(call.opts.env.AGENT_RUNNER_SUPERVISED, "1");
      assert.equal(call.opts.cwd, path.join(home, "platforms", id));
      assert.equal(call.opts.stdio[3], "ipc");
      assert.equal(existsSync(path.join(home, "platforms", id, "logs", "runner.log")), true);
    }
    assert.equal(calls[0].opts.env.AGENT_RUNNER_HOME !== calls[1].opts.env.AGENT_RUNNER_HOME, true);
    assert.equal(supervisorStatus(env).running, true);

    // 第二个总管被锁挡（测试里同一进程：把锁的 pid 换成另一个活着的进程，模拟真正常见的另一个总管进程）
    const lockFile = supervisorLockPath(env);
    writeFileSync(lockFile, `${JSON.stringify({ pid: process.ppid, version: "1.0.0", started_at: new Date().toISOString() })}\n`);
    const second = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 3000, log: () => {} });
    assert.equal(second.alreadyRunning, true);
    assert.equal(await second.done, "already-running");
    writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, version: "1.0.0", started_at: new Date().toISOString() })}\n`);

    // dev 崩溃 → 重启；self exit 0 → 不重启
    const devChild = devCall.child;
    devChild.exitCode = 1;
    devChild.emit("exit", 1, null);
    await until(() => calls.filter((c) => c.opts.env.AGENT_RUNNER_HOME === path.join(home, "platforms", "dev")).length === 2, "dev 崩溃后没有重启");
    const selfChild = selfCall.child;
    selfChild.exitCode = 0;
    selfChild.emit("exit", 0, null);
    await sleep(80);
    assert.equal(calls.filter((c) => c.opts.env.AGENT_RUNNER_HOME === path.join(home, "platforms", "self")).length, 1);

    // 新平台配对后自动拉起
    writePlatform(home, "prod");
    await until(() => calls.some((c) => c.opts.env.AGENT_RUNNER_HOME === path.join(home, "platforms", "prod")), "新平台没有自动拉起");

    // 停总管：所有活着的子进程都被停，锁清掉
    const live = calls.filter((c) => c.child && c.child.exitCode === null && !c.child.signalCode && c.opts.env.AGENT_RUNNER_HOME?.startsWith(path.join(home, "platforms")));
    await sup.stop();
    assert.equal(await sup.done, "stopped");
    for (const c of live) assert.ok(c.child.killed.length >= 1, `子进程 ${c.opts.env.AGENT_RUNNER_PLATFORM} 没被停`);
    assert.equal(readSupervisorLock(env), null);
  });

  it("S2 自更新：两个平台同时要升级只更新一次，结果都回 ok；停旧子进程、切新版本、拉起新总管、旧总管退出不留双总管", async () => {
    const home = path.join(base, "s2");
    writePlatform(home, "dev");
    writePlatform(home, "self");
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 6000;
    const spawnFn = (cmd, args, opts) => { const child = fakeChild(nextPid++); calls.push({ cmd, args, opts, child }); return child; };
    let updateCalls = 0;
    const switched = [];
    const sup = runSupervisor({
      env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 15, restartBaseMs: 5, restartMaxMs: 20, log: () => {},
      selfUpdate: async (o) => { updateCalls += 1; return { ok: true, version: "9.9.9" }; },
      switchCurrent: ({ version, env: e, platform }) => { switched.push({ version, home: e.AGENT_RUNNER_HOME, platform }); return path.join(e.AGENT_RUNNER_HOME, "bin", version, "runner.mjs"); },
    });
    await until(() => calls.length === 2, "没起两个子进程");
    const devChild = calls.find((c) => c.opts.env.AGENT_RUNNER_PLATFORM === "dev").child;
    const selfChild = calls.find((c) => c.opts.env.AGENT_RUNNER_PLATFORM === "self").child;
    devChild.emit("message", { type: "supervisor_update", id: "u-dev" });
    selfChild.emit("message", { type: "supervisor_update", id: "u-self" });
    await until(() => devChild.sent.some((m) => m.type === "supervisor_update_result") && selfChild.sent.some((m) => m.type === "supervisor_update_result"), "两个平台都没收到升级结果");
    assert.equal(updateCalls, 1);
    for (const c of [devChild, selfChild]) {
      const r = c.sent.find((m) => m.type === "supervisor_update_result");
      assert.equal(r.ok, true);
      assert.equal(r.version, "9.9.9");
    }
    assert.equal(await sup.done, "self-updated");
    assert.deepEqual(switched.map((s) => s.version), ["9.9.9"]);
    const newSupCall = calls.find((c) => c.args[1] === "supervisor");
    assert.ok(newSupCall, "没有拉起新总管");
    assert.equal(newSupCall.args[0], path.join(home, "bin", "9.9.9", "runner.mjs"));
    assert.equal(newSupCall.opts.detached, true);
    assert.equal(newSupCall.opts.stdio, "ignore");
    assert.equal(newSupCall.child.unrefCalled, true);
    assert.ok(devChild.killed.length >= 1 && selfChild.killed.length >= 1, "旧子进程没被停");
    assert.equal(readSupervisorLock(env), null);
    assert.equal(calls.filter((c) => c.args[1] === "start").length, 2, "升级交接时不应再重启旧子进程");
  });

  it("S4 手动停用标记：总管看见 .stopped 不拉起；标记去掉后下一轮自动拉起", async () => {
    const home = path.join(base, "s4");
    writePlatform(home, "dev");
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 7500;
    const spawnFn = (cmd, args, opts) => { const child = fakeChild(nextPid++); calls.push({ cmd, args, opts, child }); return child; };
    const sup = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 10, restartBaseMs: 5, restartMaxMs: 10, log: () => {} });
    await until(() => calls.length === 1, "没起子进程");
    markPlatformStopped("dev", env);
    await until(() => calls[0].child.killed.length >= 1, "停用后子进程没被停");
    await sleep(50);
    assert.equal(calls.length, 1, "停用期间不应拉起");
    unmarkPlatformStopped("dev", env);
    await until(() => calls.length === 2, "恢复后没有自动拉起");
    await sup.stop();
  });

  it("S5 只在配对身份变时重启子进程：改 bot_dirs/search/official 不重启；token/server 变才重启", async () => {
    const home = path.join(base, "s5");
    writePlatform(home, "dev", { server: "http://one.example" });
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 7800;
    const spawnFn = (cmd, args, opts) => { const child = fakeChild(nextPid++); calls.push({ cmd, args, opts, child }); return child; };
    const sup = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 10, restartBaseMs: 5, restartMaxMs: 10, log: () => {} });
    await until(() => calls.length === 1, "没起子进程");
    const file = platformConfigFile("dev", env);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    // 身份字段不变，只改子运行器自己会写的那些（且文件大小/mtime 都变了）
    writeFileSync(file, `${JSON.stringify({ ...cfg, bot_dirs: { "bot-a": "/some/dir" }, search: { provider: "tavily", key: "x".repeat(500) }, official: { kimi: { token: "y".repeat(500) } } }, null, 2)}\n`);
    await sleep(80);
    assert.equal(calls.length, 1, "改 bot_dirs/search/official 不应重启子进程");
    // token 变 → 重启
    const cur = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...cur, token: "tok-dev-new" }, null, 2)}\n`);
    await until(() => calls.length === 2, "token 变后没重启");
    assert.ok(calls[0].child.killed.length >= 1, "旧子进程没被停");
    // server 变 → 再重启
    const cur2 = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...cur2, server: "http://two.example" }, null, 2)}\n`);
    await until(() => calls.length === 3, "server 变后没重启");
    await sup.stop();
  });

  it("S6 exit 0 后原因持久化并显示；start --platform 清掉原因，运行中总管重置停用并重新拉起", async () => {
    const home = path.join(base, "s6");
    writePlatform(home, "dev");
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 7900;
    const spawnFn = (cmd, args, opts) => { const child = fakeChild(nextPid++); calls.push({ cmd, args, opts, child }); return child; };
    const sup = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 10, restartBaseMs: 5, restartMaxMs: 10, log: () => {} });
    try {
      await until(() => calls.length === 1, "没起子进程");
      const child = calls[0].child;
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await until(() => existsSync(platformExitReasonFile("dev", env)), "exit 0 后没写退出原因");
      await sleep(50);
      assert.equal(calls.length, 1, "exit 0 后不应自动拉起");
      const reason = readPlatformExitReason("dev", env);
      assert.equal(reason.kind, "exit0");
      assert.match(reason.message, /start --platform dev/);
      const rep = platformStatuses(env);
      assert.equal(rep.platforms[0].running, false);
      assert.equal(rep.platforms[0].exitReason.kind, "exit0");
      // status --platform dev 显示退出原因
      const out = [];
      const origLog = console.log; console.log = (...a) => out.push(a.join(" "));
      try {
        await withProcessEnv(env, async () => { await main(["status", "--platform", "dev"], "agent-hub-runner", { platform: "linux" }); });
      } finally { console.log = origLog; }
      assert.match(out.join("\n"), /已退出：.*start --platform dev/);
      // start --platform dev（总管在跑）清掉原因，总管下一轮重置停用并重新拉起
      const out2 = [];
      console.log = (...a) => out2.push(a.join(" "));
      try {
        await withProcessEnv(env, async () => { await main(["start", "--platform", "dev"], "agent-hub-runner", { platform: "linux" }); });
      } finally { console.log = origLog; }
      assert.match(out2.join("\n"), /已清除/);
      assert.equal(existsSync(platformExitReasonFile("dev", env)), false);
      await until(() => calls.length === 2, "清除退出原因后总管没重新拉起");
    } finally { await sup.stop(); }
  });

  it("S7 自更新拉起新总管失败：重试后回退保留旧总管并重新拉起平台子进程，不把平台全丢掉", async () => {
    const home = path.join(base, "s7");
    writePlatform(home, "dev");
    const env = cleanEnv(home);
    const calls = [];
    let nextPid = 8000;
    const spawnFn = (cmd, args, opts) => {
      if (args[1] === "supervisor") throw new Error("spawn 失败");
      const child = fakeChild(nextPid++); calls.push({ cmd, args, opts, child }); return child;
    };
    const sup = runSupervisor({
      env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 10, restartBaseMs: 5, restartMaxMs: 10, log: () => {},
      selfUpdate: async () => ({ ok: true, version: "9.9.9" }),
      switchCurrent: ({ version, env: e }) => path.join(e.AGENT_RUNNER_HOME, "bin", version, "runner.mjs"),
    });
    try {
      await until(() => calls.length === 1, "没起子进程");
      calls[0].child.emit("message", { type: "supervisor_update", id: "u1" });
      await until(() => calls.length >= 2, "回退后旧总管没重新拉起平台子进程");
      assert.equal(calls.filter((c) => c.args[1] === "start").length >= 2, true);
      assert.equal(supervisorStatus(env).running, true, "回退后旧总管应继续握着锁");
    } finally { await sup.stop(); }
  });

  it("S3 自更新失败：结果回 ok:false、不停子进程、不拉新总管；下次还能再试（不锁死）", async () => {
    const home = path.join(base, "s3");
    writePlatform(home, "dev");
    const env = cleanEnv(home);
    const calls = [];
    const spawnFn = (cmd, args, opts) => { const child = fakeChild(7000 + calls.length); calls.push({ cmd, args, opts, child }); return child; };
    let n = 0;
    const sup = runSupervisor({ env, version: "1.0.0", runnerScript: "/fake/runner.mjs", spawnFn, scanMs: 1000, log: () => {}, selfUpdate: async () => { n += 1; return n === 1 ? { ok: false, error: "查不到最新版，没有更换" } : { ok: true, version: "2.0.0" }; }, switchCurrent: ({ version, env: e }) => path.join(e.AGENT_RUNNER_HOME, "bin", version, "runner.mjs") });
    await until(() => calls.length === 1, "没起子进程");
    const child = calls[0].child;
    child.emit("message", { type: "supervisor_update", id: "a" });
    await until(() => child.sent.some((m) => m.type === "supervisor_update_result"), "没回失败结果");
    assert.equal(child.sent.find((m) => m.type === "supervisor_update_result").ok, false);
    assert.equal(child.killed.length, 0);
    assert.equal(calls.some((c) => c.args[1] === "supervisor"), false);
    child.emit("message", { type: "supervisor_update", id: "b" });
    await until(() => child.sent.some((m) => m.id === "b" && m.ok === true), "第二次重试没成功");
    assert.equal(n, 2);
    await sup.done;
  });
});

describe("意图-zze7p2 总管开机自启（只一个）与子运行器升级 IPC", () => {
  let base;
  before(() => { base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zze7p2-auto-"))); });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("A1 autostartOnSupervisor：只写一个 com.agenthub.runner.supervisor plist（runner.mjs supervisor），不生成每平台 plist；status/off 正常", async () => {
    const home = path.join(base, "a1-home");
    const launchAgents = path.join(base, "a1-launch");
    const env = { ...cleanEnv(home), AGENT_RUNNER_LAUNCH_AGENTS: launchAgents };
    writePlatform(home, "dev");
    writePlatform(home, "self");
    const calls = [];
    const launchctl = async (args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; };
    const r = await autostartOnSupervisor({ version: RUNNER_VERSION, srcDir: root, execPath: process.execPath, env, launchctl, platform: "darwin" });
    assert.equal(r.label, SUPERVISOR_LABEL);
    assert.equal(r.plist, supervisorPlistPath(env));
    assert.equal(existsSync(r.plist), true);
    const plist = readFileSync(r.plist, "utf8");
    assert.match(plist, /<string>[^<]*runner\.mjs<\/string>/);
    assert.match(plist, /<string>supervisor<\/string>/);
    assert.match(plist, /AGENT_RUNNER_LAUNCHD/);
    assert.equal(existsSync(path.join(launchAgents, "com.agenthub.runner.plist")), false);
    assert.equal(existsSync(path.join(home, "bin", RUNNER_VERSION, "profiles.mjs")), true);
    assert.equal(existsSync(path.join(home, "bin", RUNNER_VERSION, "supervisor.mjs")), true);
    assert.equal(r.log, supervisorLogFile(env));
    assert.ok(calls.some((a) => a[0] === "bootstrap" && a[2] === r.plist));
    const st = await autostartStatusSupervisor({ env, launchctl: async (a) => a[0] === "print" ? { code: 0, stdout: "pid = 4321", stderr: "" } : { code: 0, stdout: "", stderr: "" }, platform: "darwin" });
    assert.equal(st.installed, true);
    assert.equal(st.loaded, true);
    assert.equal(st.pid, 4321);
    assert.equal(st.version, RUNNER_VERSION);
    const off = await autostartOffSupervisor({ env, launchctl });
    assert.equal(off.wasOn, true);
    assert.equal(existsSync(r.plist), false);
  });

  it("A2 Windows 总管包装脚本跑 supervisor（不是每个平台一个）", () => {
    const s = supervisorTaskCmdText({ node: "C:\\node\\node.exe", binDir: "C:\\home\\bin", log: "C:\\home\\logs\\supervisor.log" });
    assert.match(s, /runner\.mjs" supervisor/);
    assert.match(s, /AGENT_RUNNER_LAUNCHD=1/);
    assert.equal(s.includes("--platform"), false);
  });

  it("A3 子运行器 IPC：requestSupervisorUpdate 发出 supervisor_update、按同一 id 等回 supervisor_update_result", async () => {
    const script = `import { requestSupervisorUpdate } from ${JSON.stringify(pathToFileURL(path.join(root, "runner.mjs")).href)};
process.env.AGENT_RUNNER_SUPERVISED = "1";
const r = await requestSupervisorUpdate({ timeoutMs: 10000 });
process.send({ type: "client_done", r });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env } });
    let seenReq = null;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("子进程 IPC 超时")), 12000);
      child.on("message", (m) => {
        if (m?.type === "supervisor_update") { seenReq = m; child.send({ type: "supervisor_update_result", id: m.id, ok: true, version: "2.3.4" }); }
        else if (m?.type === "client_done") { clearTimeout(timer); resolve(m.r); }
      });
      child.on("exit", (code) => { if (!seenReq) { clearTimeout(timer); reject(new Error(`子进程提前退出 ${code}`)); } });
    });
    child.kill("SIGTERM");
    assert.ok(seenReq && typeof seenReq.id === "string" && seenReq.id.length > 0);
    assert.deepEqual(result, { type: "supervisor_update_result", id: seenReq.id, ok: true, version: "2.3.4" });
  });
});
