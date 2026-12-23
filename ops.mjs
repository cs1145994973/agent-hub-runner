// @意图#R636(2026-10-27): 运行器在你电脑上真正执行 read / write / edit / bash。路径只在这里判断（S6 结论：服务器不解析用户电脑的路径）。
// @意图#R758(2026-11-08): 绑定后整台电脑都可读写，工作目录只是默认 cwd（相对路径起点）；仍然解开符号链接，不越过 OS 账号权限。
// 第一轮没有沙箱（king 定的范围）：bash 里的命令本身能碰到目录外的东西，只能靠你看清批准卡片再点。
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { editText } from "./edit.mjs";
import { opContextSnapshot } from "./project-context.mjs";
import { opGrep, opFind, opLs } from "./search-ops.mjs";

export const MAX_READ_BYTES = 20 * 1024 * 1024;
/** bash 没给 timeout 时的默认上限（秒），到点杀掉整个进程组。 */
export const DEFAULT_BASH_TIMEOUT_S = 300;

/** 把 bot 给的路径按授权目录换成绝对路径（~ 指你的家目录，相对路径相对授权目录；去掉开头的 @，和 pi 一样）。 */
// @意图#R636(2026-10-27): 相对路径一律相对授权目录
export function expandPath(p, root) {
  let s = String(p).replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (s.startsWith("@")) s = s.slice(1);
  if (s === "~") s = os.homedir();
  else if (s.startsWith("~/")) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(root, s);
}

/** 真实路径：存在的直接 realpath；不存在的找到最近的已存在上级再拼回去；悬空的符号链接按它指向的地方算。 */
// @意图#R636(2026-10-27): 挡住 ../、越界符号链接、悬空符号链接（写的时候会顺着链接写到目录外）
export async function realOf(abs, depth = 0) {
  if (depth > 40) throw new Error("符号链接太多层");
  try {
    return await fs.realpath(abs);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    let st;
    try { st = await fs.lstat(abs); } catch { st = undefined; }
    if (st?.isSymbolicLink()) {
      const target = path.resolve(path.dirname(abs), await fs.readlink(abs));
      return realOf(target, depth + 1);
    }
    const parent = path.dirname(abs);
    if (parent === abs) throw e;
    return path.join(await realOf(parent, depth + 1), path.basename(abs));
  }
}

export const inside = (real, root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** 换算成真实路径；R758 起不再限制在 root 内，root 只用来解析相对路径。 */
export async function resolveInside(p, root) {
  if (typeof p !== "string" || !p.trim()) throw new Error("路径是空的");
  try { return await realOf(expandPath(p, root)); } catch (e) { throw new Error(`无法解析路径：${p}（${e?.code ?? e?.message ?? e}）`); }
}

/**
 * @意图-q6kvzh(2026-11-26): 服务器下发的文件只能落在共享资料库里（king 定：与 bot 自定义工作目录无关）。
 * 只接受库内相对路径：绝对路径、`..` 越界、符号链接指向库外一律拒绝；父目录自动建；同名不覆盖，加 -2/-3 后缀。
 * 返回真实绝对落点（字符串），调用方负责写盘。
 */
export async function opDownloadTarget(root, relPath) {
  const libRoot = await realOf(root);
  if (typeof relPath !== "string" || !relPath.trim()) throw new Error("路径是空的");
  const raw = relPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").trim();
  if (raw.startsWith("@")) throw new Error(`不能下载到 ${relPath}：路径要用库内相对路径（例如 素材/a.png）`);
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("~")) {
    throw new Error(`不能下载到 ${relPath}：只能用共享资料库内的相对路径（例如 素材/a.png）`);
  }
  if (raw.split(/[\\/]+/).includes("..")) throw new Error(`不能下载到 ${relPath}：路径不能含 ..`);
  const target = await realOf(path.resolve(libRoot, raw));
  if (!inside(target, libRoot)) throw new Error(`不能下载到 ${relPath}：只能放在共享资料库里面`);
  if (target === libRoot) throw new Error(`不能下载到 ${relPath}：要给一个文件名，不能是资料库目录本身`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // 建完目录再解一次，防止父目录里藏符号链接把落点带到库外
  const finalTarget = await realOf(target);
  if (!inside(finalTarget, libRoot)) throw new Error(`不能下载到 ${relPath}：只能放在共享资料库里面`);
  const dir = path.dirname(finalTarget);
  const ext = path.extname(finalTarget);
  const stem = path.basename(finalTarget, ext);
  let candidate = finalTarget;
  for (let n = 2; ; n++) {
    try { await fs.lstat(candidate); } catch { break; } // 不存在，就用这个
    candidate = path.join(dir, `${stem}-${n}${ext}`);
  }
  return candidate;
}

function imageMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  const head = buf.subarray(0, 6).toString("latin1");
  if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  return null;
}

/** read：返回整份文字（截断由服务器照 pi 原版做）或图片。 */
// @意图#R636(2026-10-27): 读文件不用批准，但同样只能读授权目录里的
export async function opRead(args, root) {
  const real = await resolveInside(args.path, root);
  const st = await fs.stat(real);
  if (st.isDirectory()) throw new Error(`${args.path} 是目录，不是文件（看目录里有什么用 ${process.platform === "win32" ? "PowerShell 的 Get-ChildItem" : "bash 的 ls"}）`);
  if (st.size > MAX_READ_BYTES) throw new Error(`${args.path} 太大（${st.size} 字节），超过 ${MAX_READ_BYTES} 字节；用 bash 的 head/sed 看一部分`);
  const buf = await fs.readFile(real);
  const mime = imageMime(buf);
  if (mime) return { kind: "image", mime, data: buf.toString("base64") };
  return { kind: "text", text: buf.toString("utf8") };
}

/** write：建好上级目录再整份写入。 */
// @意图#R690(2026-11-01): 写成功后交给 onChange 存一份改动记录（写进去的内容），存记录的事不影响写本身
// @意图#R636(2026-10-27): 写文件（已经过批准，只执行这一次）
export async function opWrite(args, root, { onChange } = {}) {
  if (typeof args.content !== "string") throw new Error("content 必须是文字");
  const real = await resolveInside(args.path, root);
  await fs.mkdir(path.dirname(real), { recursive: true });
  await fs.writeFile(real, args.content, "utf8");
  await onChange?.({ tool: "write", path: args.path, content: args.content });
  return { bytes: Buffer.byteLength(args.content, "utf8") };
}

/** edit：和 pi 原版同样的精确替换。 */
// @意图#R690(2026-11-01): 写回成功后把改前（读到的原文）、改后（写回的内容）交给 onChange 算对比、存记录：同一个函数里拿到的两份，不会和别的改动串
// @意图#R636(2026-10-27): 改文件（已经过批准，只执行这一次）
export async function opEdit(args, root, { onChange } = {}) {
  if (!Array.isArray(args.edits) || args.edits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  const real = await resolveInside(args.path, root);
  let raw;
  try { raw = await fs.readFile(real, "utf8"); } catch (e) { throw new Error(`Could not edit file: ${args.path}. Error code: ${e?.code ?? "unknown"}.`); }
  const next = editText(raw, args.edits, args.path);
  await fs.writeFile(real, next, "utf8");
  await onChange?.({ tool: "edit", path: args.path, before: raw, after: next });
  return { replaced: args.edits.length };
}

function killGroup(child, platform = process.platform) {
  if (!child.pid) return;
  // @意图#R721(2026-11-02): Windows 没有负进程组，要 taskkill /T /F 才能连子进程一起杀
  if (platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* 进程已经没了 */ }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* 进程组已经没了 */ }
  try { child.kill("SIGKILL"); } catch { /* ignore */ }
}

/** 命令正常结束（或超时／中止）后，给本命令进程组里残留子进程的宽限：先 TERM，等这么久还在就 KILL。 */
// @意图-3hfwgd(2026-12-23): 命令结束时清掉本命令进程组里的残留子进程——夜里清掉的 10 个孤儿无头 Chrome 就是命令里后台留下、
//   shell 退出了它们还在原进程组里挂着；只在超时／中止时才 killGroup 不够。
export const BASH_REAP_GRACE_MS = 1000;
const BASH_REAP_POLL_MS = 50;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** POSIX 上这个进程组里还有活成员吗（kill(-pgid, 0)：ESRCH＝没了，EPERM＝有但不归我杀）。 */
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/**
 * @意图-3hfwgd(2026-12-23): 回收一条命令留下的进程组残留（POSIX 才有效：detached 的 shell 自己就是组长，pgid＝它的 pid）。
 * 组里没残留时立刻返回（绝大多数命令零开销）；有的话先 SIGTERM，最多等 graceMs（约 1 秒），还在就 SIGKILL。
 * 只动这一个进程组：并发命令是各自的组、长期终端是另一套 PTY、setsid/nohup 脱离到新组的进程本来就清不到。
 * Windows 没有负进程组、父进程退出后 taskkill /T 也找不到树，暂不覆盖。
 */
export async function reapGroup(pgid, { platform = process.platform, graceMs = BASH_REAP_GRACE_MS } = {}) {
  if (platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return;
  if (!groupAlive(pgid)) return;
  try { process.kill(-pgid, "SIGTERM"); } catch { /* 组已经没了 */ }
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    await sleepMs(BASH_REAP_POLL_MS);
    if (!groupAlive(pgid)) return;
  }
  try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  for (let i = 0; i < 20 && groupAlive(pgid); i += 1) await sleepMs(25);
}

/**
 * 按平台选执行器。
 * Windows 上没有 bash：用 PowerShell，整段脚本转 UTF-16LE base64 传给 -EncodedCommand。
 * 这样一次解决两个实现时踩到的坑：① 中文参数走 -Command 会按 ANSI 代码页解码成乱码；
 * ② powershell -Command 的退出码恒为 0，得靠脚本尾巴的 exit $LASTEXITCODE 才拿得到真实结果。
 */
// @意图#R721(2026-11-02): Windows 用 PowerShell 跑命令（客户是小白，不能要求装 Git Bash）
export function shellFor(command, platform = process.platform) {
  if (platform === "win32") {
    // $ProgressPreference 必须关：不加的话 PowerShell 会把进度流序列化成 #< CLIXML ... 写到 stderr，模型会看到一堆垃圾。
    // `2>&1 | ForEach-Object { "$_" }`：错误也要转成纯字符串，否则 ErrorRecord 会被序列化成 CLIXML；
    // 用管道逐条处理，保持边跑边输出（不缓冲）。
    const script = [
      "$ProgressPreference = 'SilentlyContinue'",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
      "$OutputEncoding=[Text.Encoding]::UTF8",
      "& {",
      command,
      '} 2>&1 | ForEach-Object { "$_" }',
      "exit $LASTEXITCODE",
      "",
    ].join("\n");
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    };
  }
  return { file: "bash", args: ["-c", command] };
}

/**
 * bash：在授权目录里用你终端的环境变量跑（服务器的环境变量不下发）。输出边跑边交给 onData；
 * 超时或 signal 中止时杀掉整个进程组。返回 { exitCode, timedOut, aborted }。
 */
// @意图#R636(2026-10-27): 跑命令（已经过批准，只执行这一次），有超时，超时杀进程
export function opBash(args, root, { onData, signal, platform = process.platform } = {}) {
  const command = args.command;
  if (typeof command !== "string" || !command.trim()) return Promise.reject(new Error("command 是空的"));
  let timeoutS = DEFAULT_BASH_TIMEOUT_S;
  if (args.timeout !== undefined && args.timeout !== null) {
    const t = Number(args.timeout);
    if (!Number.isFinite(t) || t <= 0) return Promise.reject(new Error("Invalid timeout: must be a finite number of seconds"));
    timeoutS = t;
  }
  const shell = shellFor(command, platform);
  return new Promise((resolve, reject) => {
    const child = spawn(shell.file, shell.args, { cwd: root, detached: platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: process.env, windowsHide: true });
    let timedOut = false;
    let aborted = false;
    // @意图-3hfwgd(2026-12-23): 主 shell 一退出（正常退出也算）就开始清本命令进程组里的残留；
    //   不等 close——后台子进程可能攥着 stdout/stderr 管道让 close 迟迟不来，清掉后管道才关、结果才返回。
    let reaping;
    const startReap = () => {
      if (!reaping) {
        reaping = reapGroup(child.pid, { platform }).catch((e) => {
          console.error(`reap bash process group failed pid=${child.pid}: ${e instanceof Error ? e.message : String(e)}`);
        });
      }
      return reaping;
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(child, platform); }, timeoutS * 1000);
    const onAbort = () => { aborted = true; killGroup(child, platform); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d) => onData?.(d));
    child.stderr.on("data", (d) => onData?.(d));
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    child.on("error", (e) => { done(); reject(e); });
    child.on("exit", () => { void startReap(); });
    child.on("close", (code, sig) => {
      done();
      const exitCode = code ?? (sig ? 128 + (os.constants.signals[sig] ?? 0) : 1);
      const finish = () => resolve({ exitCode, timedOut, aborted, timeout: timeoutS });
      if (reaping) void reaping.then(finish);
      else finish();
    });
  });
}

/** 按 op 分派；未知 op 拒绝。 */
// @意图#R690(2026-11-01): write、edit 也收 extra（onChange 存改动记录）
// @意图#R745(2026-11-06): 另加只读 context_snapshot（无路径入参）
// @意图#R636(2026-10-27): 协议里原有四种工具调用
// @意图#R745(2026-11-06): 从客户已授权目录加载项目规则并按需提供技能
export function runOp(op, args, root, extra) {
  const a = args && typeof args === "object" ? args : {};
  if (op === "read") return opRead(a, root);
  if (op === "write") return opWrite(a, root, extra);
  if (op === "edit") return opEdit(a, root, extra);
  if (op === "bash") return opBash(a, root, extra);
  if (op === "context_snapshot") return opContextSnapshot(a, root); // 固定扫授权根，忽略路径参数
  // @意图#R943(2026-11-24): grep/find/ls 转发版（pi 内置同名工具搜服务器 cwd，搜不到用户电脑）
  if (op === "grep") return opGrep(a, root, extra);
  if (op === "find") return opFind(a, root, extra);
  if (op === "ls") return opLs(a, root, extra);
  return Promise.reject(new Error(`未知操作 ${op}`));
}
