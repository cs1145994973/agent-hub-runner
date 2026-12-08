// @意图-b2mthu(2026-12-07): saveConfig 原子写——写失败时原配置逐字不变、临时文件清掉。
// 背景：原来直接覆盖写，数据盘满时会把 config.json 截成 0 字节，之后即使腾出空间也连不上（2026-12-07 真机 e2e 踩到）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { saveConfig } from "../runner.mjs";

describe("saveConfig 原子写", () => {
  let dir;
  before(() => { dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "save-config-"))); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it("正常保存：内容写进去、权限 600、不留临时文件", () => {
    const file = path.join(dir, "a", "config.json");
    saveConfig({ server: "https://x", device_id: "dev-1", token: "tok" }, file);
    const text = readFileSync(file, "utf8");
    assert.deepEqual(JSON.parse(text), { server: "https://x", device_id: "dev-1", token: "tok" });
    assert.equal(text.endsWith("\n"), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(path.dirname(file)), ["config.json"]);
  });

  it("覆盖已有配置：旧内容被整体换掉", () => {
    const file = path.join(dir, "b", "config.json");
    saveConfig({ device_id: "dev-old", token: "tok-old" }, file);
    saveConfig({ device_id: "dev-new", token: "tok-new" }, file);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { device_id: "dev-new", token: "tok-new" });
  });

  it("临时文件写不了（磁盘满／没权限）时：原配置逐字不变", () => {
    const d = path.join(dir, "c");
    mkdirSync(d);
    const file = path.join(d, "config.json");
    const before = `{"device_id":"dev-old","token":"tok-old"}\n`;
    writeFileSync(file, before, { mode: 0o600 });
    // 把 saveConfig 要用的临时文件路径占成一个目录：打开它会失败（EISDIR），模拟「写不进去」
    const tmp = path.join(d, `.config.json.tmp-${process.pid}`);
    mkdirSync(tmp);
    assert.throws(() => saveConfig({ device_id: "dev-new", token: "tok-new" }, file));
    assert.equal(readFileSync(file, "utf8"), before);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("最后一步 rename 失败时：临时文件清掉、目标不动", () => {
    const d = path.join(dir, "e");
    mkdirSync(d);
    const target = path.join(d, "config.json");
    mkdirSync(target);
    writeFileSync(path.join(target, "keep"), "x");
    assert.throws(() => saveConfig({ device_id: "d", token: "t" }, target));
    assert.deepEqual(readdirSync(d), ["config.json"], "临时文件不能留下");
    assert.deepEqual(readdirSync(target), ["keep"], "目标不能被动过");
  });
});
