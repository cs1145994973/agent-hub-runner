// @意图-mnb4pu(2026-12-24): verify_dir 带 root（共享资料库根）的边界校验单测：解开符号链接后也要在根以内；
// 是文件／不存在／没权限／越界都拒并说人话；不带 root 的旧行为不变。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createSession, isInsideDir, saveConfig } from "../runner.mjs";

describe("verify_dir 共享资料库根边界（runner）", () => {
  let base;
  let lib;
  let outside;
  let session;
  let out;
  const send = (m) => out.push(m);
  const verify = async (msg) => {
    out = [];
    await session.onMessage({ type: "verify_dir", id: "v", ...msg }, send);
    return out.at(-1);
  };
  before(() => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vdr-")));
    lib = path.join(base, "lib");
    outside = path.join(base, "outside");
    mkdirSync(path.join(lib, "sub"), { recursive: true });
    mkdirSync(path.join(outside, "secret"), { recursive: true });
    writeFileSync(path.join(lib, "file.txt"), "x");
    symlinkSync(outside, path.join(lib, "escape"), "dir"); // 共享根里有一个指向外面的符号链接
    const file = path.join(base, "cfg.json");
    saveConfig({ server: "http://127.0.0.1:1", device_id: "dev-x", token: "t", name: "m", bot_dirs: { "bot-a": lib } }, file);
    session = createSession(JSON.parse(readFileSync(file, "utf8")), { log: () => {}, platform: "linux", file });
  });
  after(() => { try { chmodSync(path.join(lib, "noperm"), 0o700); } catch { /* */ } rmSync(base, { recursive: true, force: true }); });

  it("R1 isInsideDir：等于／子目录算里面；外面、同级前缀、.. 不算", () => {
    assert.equal(isInsideDir(lib, lib), true);
    assert.equal(isInsideDir(path.join(lib, "sub"), lib), true);
    assert.equal(isInsideDir(outside, lib), false);
    assert.equal(isInsideDir(`${lib}-other`, lib), false);
    assert.equal(isInsideDir(path.join(lib, "..", "outside"), lib), false);
  });

  it("R2 verify_dir 带 root：根以内过；根外、符号链接越界、文件、不存在都拒且有中文理由", async () => {
    const good = await verify({ path: path.join(lib, "sub"), root: lib });
    assert.equal(good.ok, true);
    assert.equal(good.dir, path.join(lib, "sub"));

    const out1 = await verify({ path: outside, root: lib });
    assert.equal(out1.ok, false);
    assert.match(out1.error, /只能选共享资料库以内/);

    const esc = await verify({ path: path.join(lib, "escape"), root: lib });
    assert.equal(esc.ok, false);
    assert.match(esc.error, /只能选共享资料库以内/);

    const f = await verify({ path: path.join(lib, "file.txt"), root: lib });
    assert.equal(f.ok, false);
    assert.match(f.error, /不是目录/);

    const nope = await verify({ path: path.join(lib, "nope"), root: lib });
    assert.equal(nope.ok, false);
    assert.match(nope.error, /不存在/);
  });

  it("R3 没权限：打不开的目录拒绝并说「没有权限」", async () => {
    mkdirSync(path.join(lib, "noperm"));
    chmodSync(path.join(lib, "noperm"), 0o000);
    const r = await verify({ path: path.join(lib, "noperm"), root: lib });
    assert.equal(r.ok, false);
    assert.match(r.error, /没有权限/);
  });

  it("R4 不带 root 的旧行为不变：根外目录也能过（网页『我的电脑』原有整台电脑可选）", async () => {
    const r = await verify({ path: outside });
    assert.equal(r.ok, true);
    assert.equal(r.dir, outside);
  });
});
