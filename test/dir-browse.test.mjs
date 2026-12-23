// @意图-yscjnc(2026-12-21): 网页版目录浏览器（runner 侧）单测：列目录（含隐藏开关/排序/kind）＋走消息通道。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { browseDirectory, hiddenNamesWindows, listRoots } from "../dir-browse.mjs";
import { createSession, saveConfig } from "../runner.mjs";

describe("网页版目录浏览器（runner）", () => {
  let base;
  before(() => { base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dirb-"))); });
  after(() => { rmSync(base, { recursive: true, force: true }); });

  it("D1 列目录：只列名字和类型、文件夹排前、默认不列隐藏项", async () => {
    const root = path.join(base, "d1"); mkdirSync(path.join(root, "beta"), { recursive: true }); mkdirSync(path.join(root, "Alpha"), { recursive: true });
    writeFileSync(path.join(root, "b.txt"), "B"); writeFileSync(path.join(root, "a.txt"), "A"); writeFileSync(path.join(root, ".secret"), "S"); mkdirSync(path.join(root, ".hidden-dir"));
    const r = await browseDirectory(root);
    assert.equal(r.path, root); assert.equal(r.parent, path.dirname(root));
    assert.ok(Array.isArray(r.roots) && r.roots.length > 0);
    assert.deepEqual(r.entries.map((e) => e.name), ["Alpha", "beta", "a.txt", "b.txt"]);
    assert.deepEqual(r.entries.map((e) => e.kind), ["dir", "dir", "file", "file"]);
    assert.equal(r.entries.some((e) => e.name === ".secret" || e.name === ".hidden-dir"), false);
    assert.equal(r.more, false); assert.equal(typeof r.home, "string");
  });

  it("D2 showHidden：隐藏文件、隐藏文件夹也列", async () => {
    const root = path.join(base, "d2"); mkdirSync(root, { recursive: true }); mkdirSync(path.join(root, ".hd")); writeFileSync(path.join(root, ".secret"), "S");
    const r = await browseDirectory(root, { showHidden: true });
    const names = r.entries.map((e) => e.name);
    assert.ok(names.includes(".secret")); assert.ok(names.includes(".hd"));
    assert.equal(r.entries.find((e) => e.name === ".hd").kind, "dir");
  });

  it("D3 坏路径有错、不是目录报错", async () => {
    await assert.rejects(() => browseDirectory(path.join(base, "nope")), /目录不存在/);
    const f = path.join(base, "d3.txt"); writeFileSync(f, "x");
    await assert.rejects(() => browseDirectory(f), /不是目录/);
  });

  it("D4 createSession 走 browse_dir / verify_dir 消息：默认从该 bot 的目录起", async () => {
    const root = path.join(base, "d4"); mkdirSync(root); writeFileSync(path.join(root, "x.txt"), "x");
    const file = path.join(base, "d4.json");
    saveConfig({ server: "http://127.0.0.1:1", device_id: "dev-x", token: "t", name: "m", bot_dirs: { "bot-a": root } }, file);
    const s = createSession(JSON.parse(readFileSync(file, "utf8")), { log: () => {}, platform: "linux", file });
    const out = []; const send = (m) => out.push(m);
    await s.onMessage({ type: "browse_dir", id: "b1", bot_id: "bot-a" }, send);
    assert.equal(out.at(-1).type, "result"); assert.equal(out.at(-1).ok, true); assert.equal(out.at(-1).path, root);
    assert.ok(out.at(-1).entries.some((e) => e.name === "x.txt" && e.kind === "file"));
    await s.onMessage({ type: "verify_dir", id: "v1", path: root }, send);
    assert.deepEqual(out.at(-1), { type: "result", id: "v1", ok: true, dir: root });
    await s.onMessage({ type: "verify_dir", id: "v2", path: path.join(base, "nope") }, send);
    assert.equal(out.at(-1).ok, false);
  });

  it("D5 Windows 分支（模拟，未真机）：hiddenNamesWindows 认 attrib 的 H 标志；listRoots('win32') 只回存在的盘符", async () => {
    // attrib 输出照 Windows 真格式：属性列在盘符前，H = 隐藏
    const fakeExec = (cmd, args, opts, cb) => cb(null, "A    H               C:\\Users\\me\\secret.txt\r\nA                    C:\\Users\\me\\plain.txt\r\n    H               C:\\Users\\me\\hdir\r\n");
    const hs = await hiddenNamesWindows("C:\\Users\\me", fakeExec);
    assert.deepEqual([...hs].sort(), ["hdir", "secret.txt"]);
    const errExec = (cmd, args, opts, cb) => cb(new Error("no attrib"));
    assert.equal((await hiddenNamesWindows("C:\\Users\\me", errExec)).size, 0);
    const fakeStat = async (p) => { if (p === "C:\\" || p === "E:\\") return { isDirectory: () => true }; throw new Error("ENOENT"); };
    assert.deepEqual(await listRoots("win32", fakeStat), [{ name: "C:\\", path: "C:\\" }, { name: "E:\\", path: "E:\\" }]);
    assert.deepEqual(await listRoots("darwin", fakeStat), [{ name: "/", path: "/" }]);
  });

  it("D6 Windows 分支：隐藏属性文件默认不列，showHidden 才列；盘符 roots 走注入的 stat", async () => {
    const root = path.join(base, "d6"); mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "secret.txt"), "s"); writeFileSync(path.join(root, "plain.txt"), "p");
    const attribExec = (cmd, args, opts, cb) => cb(null, "A    H               C:\\d6\\secret.txt\r\nA                    C:\\d6\\plain.txt\r\n");
    const fakeStat = async (p) => { if (p === "C:\\") return { isDirectory: () => true }; throw new Error("ENOENT"); };
    const off = await browseDirectory(root, { platform: "win32", attribExec, stat: fakeStat });
    assert.deepEqual(off.entries.map((e) => e.name), ["plain.txt"]);
    assert.equal(off.entries.some((e) => e.name === "secret.txt"), false);
    assert.deepEqual(off.roots, [{ name: "C:\\", path: "C:\\" }]);
    const on = await browseDirectory(root, { platform: "win32", showHidden: true, attribExec, stat: fakeStat });
    assert.ok(on.entries.some((e) => e.name === "secret.txt"));
  });

  it("D7 默认目录（bot 旧目录）已不存在：回落到用户主目录，不报错；显式传的坏路径照旧报错", async () => {
    const file = path.join(base, "d7.json");
    saveConfig({ server: "http://127.0.0.1:1", device_id: "dev-x", token: "t", name: "m", bot_dirs: { "bot-a": path.join(base, "gone-dir") } }, file);
    const s = createSession(JSON.parse(readFileSync(file, "utf8")), { log: () => {}, platform: "linux", file });
    const out = []; const send = (m) => out.push(m);
    await s.onMessage({ type: "browse_dir", id: "b1", bot_id: "bot-a" }, send);
    assert.equal(out.at(-1).ok, true); assert.equal(out.at(-1).path, realpathSync(os.homedir()));
    await s.onMessage({ type: "browse_dir", id: "b2", bot_id: "bot-a", path: path.join(base, "gone-dir") }, send);
    assert.equal(out.at(-1).ok, false);
  });
});
