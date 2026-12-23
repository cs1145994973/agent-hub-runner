// @意图-yscjnc(2026-12-21): 网页版目录浏览器的 runner 侧——只读列目录（名字＋类型，不读文件内容）。
// 整台电脑可翻：从用户主目录起可上一级到根（Windows 先列盘符）；默认不列隐藏项，showHidden 才列。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const DIR_BROWSE_LIMIT = 500;

function isHiddenName(name) {
  return name.startsWith(".");
}

/** Windows 的隐藏属性读不到（fs.stat 没有），用系统自带的 attrib 列一遍：带 H 标志的名字。测试可注入 exec。 */
export function hiddenNamesWindows(dirPath, exec = execFile) {
  return new Promise((resolve) => {
    exec("attrib", [path.join(dirPath, "*")], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(new Set());
      const out = new Set();
      for (const line of String(stdout).split(/\r?\n/)) {
        const i = line.search(/[A-Za-z]:\\/);
        if (i < 0) continue;
        if (line.slice(0, i).includes("H")) {
          // 取最后一段名字（不用 path.basename：测试在非 Windows 上验也要对，反斜杠也算分隔符）
          const name = line.slice(i).trim().split(/[\\/]/).filter(Boolean).pop();
          if (name) out.add(name);
        }
      }
      resolve(out);
    });
  });
}

/** 盘符（非 Windows 只有 /）。stat 可注入：单测在 macOS 上验 Windows 分支。 */
export async function listRoots(platform, stat = (p) => fs.stat(p)) {
  if (platform !== "win32") return [{ name: "/", path: "/" }];
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const p = `${String.fromCharCode(c)}:\\`;
    try { if ((await stat(p)).isDirectory()) out.push({ name: p, path: p }); } catch { /* 没有这个盘 */ }
  }
  return out;
}

/**
 * 列一层目录。返回 { path, parent, home, roots, entries:[{name,kind,path}], more }。
 * 只给名字和类型：文件夹 kind:"dir"，文件 kind:"file"；不读文件内容。文件夹排前再按名字。
 */
export async function browseDirectory(target, { showHidden = false, platform = process.platform, stat = (p) => fs.stat(p), attribExec = execFile } = {}) {
  const wanted = String(target ?? "");
  if (!wanted.trim()) throw new Error("没有给目录");
  let real;
  try { real = await fs.realpath(path.resolve(wanted)); } catch { throw new Error(`目录不存在：${wanted}`); }
  const st = await fs.stat(real).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`不是目录：${wanted}`);
  let dirents;
  try { dirents = await fs.readdir(real, { withFileTypes: true }); } catch (e) { throw new Error(`打不开这个目录：${e?.message ?? e}`); }
  const winHidden = platform === "win32" ? await hiddenNamesWindows(real, attribExec) : null;
  const entries = [];
  for (const d of dirents) {
    const hidden = isHiddenName(d.name) || (winHidden?.has(d.name) ?? false);
    if (hidden && !showHidden) continue;
    let kind = d.isDirectory() ? "dir" : "file";
    if (d.isSymbolicLink()) {
      const s = await fs.stat(path.join(real, d.name)).catch(() => null);
      if (!s) continue;
      kind = s.isDirectory() ? "dir" : "file";
    }
    entries.push({ name: d.name, kind, path: path.join(real, d.name) });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  const more = entries.length > DIR_BROWSE_LIMIT;
  if (more) entries.length = DIR_BROWSE_LIMIT;
  const parentPath = path.dirname(real);
  return { path: real, parent: parentPath === real ? null : parentPath, home: os.homedir(), roots: await listRoots(platform, stat), entries, more };
}
