// @意图-m6pf6r(2026-12-24): 运行器平台标识固定值（HUB_PLATFORM_ID）测试：
//   服务器配对响应带 platform → 运行器自动建 platforms/<name>/config.json；pair --platform 入口已去掉；
//   老服务器（无 platform）按本机有无平台档案两种兜底。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { main, OLD_SERVER_PLATFORM_HINT } from "../runner.mjs";
import { platformConfigFile } from "../profiles.mjs";

const withProcessEnv = async (env, fn) => {
  const keys = ["AGENT_RUNNER_HOME", "AGENT_RUNNER_CONFIG", "AGENT_RUNNER_SHARED_HOME", "AGENT_RUNNER_PLATFORM", "AGENT_RUNNER_LAUNCHD", "AGENT_RUNNER_SUPERVISED"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return await fn(); } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
};
const cleanEnv = (home) => {
  const env = { ...process.env, AGENT_RUNNER_HOME: home };
  for (const k of ["AGENT_RUNNER_CONFIG", "AGENT_RUNNER_SHARED_HOME", "AGENT_RUNNER_PLATFORM", "AGENT_RUNNER_LAUNCHD", "AGENT_RUNNER_SUPERVISED"]) delete env[k];
  return env;
};

describe("意图-m6pf6r 运行器平台标识固定值", () => {
  let base, srv, server;
  before(async () => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "m6pf6r-")));
    srv = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += String(d); });
      req.on("end", () => {
        const code = JSON.parse(body || "{}").code;
        res.writeHead(201, { "content-type": "application/json" });
        if (code === "GOOD") res.end(JSON.stringify({ device_id: "dev-good", token: "tok-good", platform: "dev" }));
        else if (code === "SELF") res.end(JSON.stringify({ device_id: "dev-self", token: "tok-self", platform: "self" }));
        else if (code === "BADNAME") res.end(JSON.stringify({ device_id: "dev-bad", token: "tok-bad", platform: "bad name" }));
        else res.end(JSON.stringify({ device_id: "dev-old", token: "tok-old" }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    server = `http://127.0.0.1:${srv.address().port}`;
  });
  after(async () => { await new Promise((r) => srv.close(r)); rmSync(base, { recursive: true, force: true }); });

  it("P1 服务器响应带 platform：自动写 platforms/<name>/config.json（platform 字段、600）、不写根 config、提示带平台名", async () => {
    const home = path.join(base, "p1");
    const out = [];
    const orig = console.log; console.log = (...a) => out.push(a.join(" "));
    try {
      await withProcessEnv(cleanEnv(home), async () => {
        await main(["pair", `GOOD@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false });
      });
    } finally { console.log = orig; }
    const file = path.join(home, "platforms", "dev", "config.json");
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(path.join(home, "config.json")), false);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).platform, "dev");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).token, "tok-good");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(out.join("\n"), /配对成功（平台 dev，/);
  });

  it("P2 pair --platform 不再接受（平台名由服务器定）", async () => {
    await assert.rejects(main(["pair", `GOOD@${server}`, "--platform", "dev", "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false }), /不再接受 --platform/);
  });

  it("P3 老服务器无 platform、本机无平台档案：照旧写旧单 config 并提示升级后再重配", async () => {
    const home = path.join(base, "p3");
    const out = [];
    const orig = console.log; console.log = (...a) => out.push(a.join(" "));
    try {
      await withProcessEnv(cleanEnv(home), async () => {
        await main(["pair", `OLD@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false });
      });
    } finally { console.log = orig; }
    assert.equal(existsSync(path.join(home, "config.json")), true);
    assert.equal(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")).token, "tok-old");
    assert.equal(existsSync(path.join(home, "platforms")), false);
    assert.ok(out.join("\n").includes(OLD_SERVER_PLATFORM_HINT));
  });

  it("P4 老服务器无 platform、本机已有平台档案：直接报错让先升服务器，不写旧单 config", async () => {
    const home = path.join(base, "p4");
    mkdirSync(path.join(home, "platforms", "self"), { recursive: true });
    writeFileSync(path.join(home, "platforms", "self", "config.json"), JSON.stringify({ platform: "self", server, device_id: "d", token: "t", name: "n", bot_dirs: {} }));
    await withProcessEnv(cleanEnv(home), async () => {
      await assert.rejects(main(["pair", `OLD@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false }), /先升级服务器/);
    });
    assert.equal(existsSync(path.join(home, "config.json")), false);
  });

  it("P5 服务器给的 platform 不是合法平台标识：报错、不写任何配置", async () => {
    const home = path.join(base, "p5");
    await withProcessEnv(cleanEnv(home), async () => {
      await assert.rejects(main(["pair", `BADNAME@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false }), /平台标识不合法/);
    });
    assert.equal(existsSync(path.join(home, "platforms")), false);
    assert.equal(existsSync(path.join(home, "config.json")), false);
  });

  it("P6 platform 不同名字写不同目录（self）", async () => {
    const home = path.join(base, "p6");
    await withProcessEnv(cleanEnv(home), async () => {
      await main(["pair", `SELF@${server}`, "--no-start", "--no-autostart"], "agent-hub-runner", { platform: "linux", tty: false });
    });
    assert.equal(existsSync(platformConfigFile("self", { AGENT_RUNNER_HOME: home })), true);
    assert.equal(JSON.parse(readFileSync(platformConfigFile("self", { AGENT_RUNNER_HOME: home }), "utf8")).platform, "self");
  });
});
