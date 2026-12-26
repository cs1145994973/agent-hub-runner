#!/usr/bin/env node
// @意图#R636(2026-10-27): 你电脑上的运行器（第一轮最小可用，king 定甲）：零第三方依赖，只用 Node 22+ 自带的 WebSocket、fetch、进程和文件 API。
// 用法：
//   npx -y agent-hub-runner@latest pair <配对码>@<服务器地址>     （R666：抽屉里就这一条；配完直接连上）
//   node agent-hub/runner/runner.mjs pair <配对码> [--no-start] [--server http://127.0.0.1:3220]
//   node agent-hub/runner/runner.mjs start | stop | status | autostart on|off|status | uninstall
// @意图#R666(2026-10-29): 更傻瓜（king 同意 R666）：抽屉只给一条 npx 命令、配对码后面带服务器（码@域名）、pair 默认配完直接 start（--no-start 只配对）；
//   Mac 上配对后问要不要开机自启（launchd，见 autostart.mjs）；报错一律大白话（Node 版本、连不上的各种原因、配对码不对/用过/过期、已有电脑、权限不够、配置坏了）；
//   同一份配置只能跑一个（配置旁边 <配置>.lock 记进程号）；被服务器 4409 顶掉不再重连；4401/4403/顶掉都正常退出（0）并关掉自启；
//   hello 报自己的版本和是不是开机自启，网页据此提示「有新版本」。
// @意图#R664(2026-10-29): 运行器做成客户电脑 npm 安装的小工具（包名、命令名都是 agent-hub-runner，入口 bin/agent-hub-runner.mjs）：
//   npm i -g agent-hub-runner → agent-hub-runner pair <配对码> --start --server <地址>；以后 agent-hub-runner start。仓库里 node 直接跑照旧。
// @意图#R663(2026-10-29): pair 加 --start（二甲）：配对成功后直接接着 start 连上，网页上只给一条命令；不带 --start 的老用法不变
// @意图#R640(2026-10-27): 一台电脑一个运行器，但每个 bot 有自己的授权目录（bot→目录 对照表 bot_dirs），互相碰不到；king 定乙：没有默认目录，
// 每个 bot 都要在它的私聊里「我的电脑」（R663 起是输入框下面那一行，原来是右栏）点「选择目录」，运行器在本机弹窗选。服务器只报 bot_id，定不了路径。pair 不再收 --dir。
// @意图#R639(2026-10-27): 配对不再选目录（king 定乙，替换 R637 配对时弹窗）；start 连上后在网页「我的电脑」点「选择目录」，
// 服务器经这条 WebSocket 叫运行器在 Mac 上弹系统选文件夹窗口，选完马上生效并写回配置文件。
// 配对后长期令牌和授权目录存在 ~/.agent-runner/config.json（权限 600）；目录只能由你在本机窗口里选，服务器只能叫你弹窗、定不了目录。
// （R639 时目录是一台电脑一个、配对时还能 --dir；R640 起换成每个 bot 一个，老配置里的单一 dir 读到直接忽略。）
// start 在终端前台运行，主动用 WebSocket 连服务器；按 Ctrl-C 立刻断开。没有沙箱。（R666 起有开机自启、npx 用法。）
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { execFile, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runOp } from "./ops.mjs";
import { createTerminalManager } from "./terminals.mjs"; // @意图-axw6xw(2026-12-21): 长期常驻终端会话
import { buildChangeRecord, changesDirFor, CHANGE_ID_RE, createChangeStore } from "./changes.mjs";
import { browserStatus, createBrowserManager, installBrowser } from "./browser.mjs";
import { cloudBrowserSocketOf, cloudBrowserStatus, createCloudBrowserClient, CLOUD_BROWSER_UNAVAILABLE } from "./cloud-browser.mjs"; // @意图-6srgnw(2026-12-17): 云电脑浏览器（uid 1001 宿主进程，经 unix socket）
import { searchWeb, cleanSearchConfig, searchConfigStatus } from "./search.mjs"; // R751
import { uploadLocalFile } from "./file-upload.mjs"; // R823
import { downloadToLibrary } from "./file-download.mjs"; // 意图-q6kvzh
import { createOfficial } from "./official.mjs"; // R912
import { createMcp, MCP_CAP, MCP_REMOVE_CAP } from "./mcp.mjs"; // @意图-et8xeu(2026-12-14)：MCP 服务端跑在用户电脑上的那一半
import { autostartOff, autostartOffWindows, autostartOn, autostartOnSupervisor, autostartOnSupervisorWindows, autostartOnWindows, autostartOffSupervisor, autostartOffSupervisorWindows, autostartStatus, autostartStatusSupervisor, autostartStatusSupervisorWindows, autostartStatusWindows, installCopy, integrityOk, logFileFor, ONLY_MAC, otherAutostarts, runnerHome, switchCurrent, truncateLogIfBig } from "./autostart.mjs";
import { browseDirectory } from "./dir-browse.mjs"; // @意图-yscjnc(2026-12-21): 网页版目录浏览器——只读列目录
// @意图-zze7p2(2026-12-23): 多平台（king 12-23 16:25 选 B）：platforms/<id>/ 一份平台档案 + 一个总管带多个子运行器。
import { clearPlatformExitReason, configuredPlatforms, hasConfiguredPlatforms, listPlatforms, platformConfigFile, platformEnvFor, platformLockFile, platformStoppedMarker, readPlatformExitReason, validatePlatformId } from "./profiles.mjs";
import { markPlatformStopped, platformStatuses, runSupervisor, stopPlatformProcess, stopSupervisorAndChildren, supervisorStatus, unmarkPlatformStopped, waitSupervisorHolder } from "./supervisor.mjs";

export const PROTOCOL_VERSION = 4; // R773：remove_binding（软删除 bot 时解除本机目录绑定）；R912：官方套餐登录 / 模型请求转发
/** npm 包名，也是装好后的命令名 */
export const PKG_BIN = "agent-hub-runner";
/** R666：抽屉里给的、npx 运行时提示里写的命令前缀（@latest：每次都用最新版，也不会被电脑上旧的全局安装盖掉） */
export const NPX_CMD = `npx -y ${PKG_BIN}@latest`;
/** R666：自己的版本号（读同目录的 package.json；开机自启的副本也带着它），hello 时报给服务器 */
export const RUNNER_VERSION = (() => { try { return String(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version); } catch { return "0.0.0"; } })();
/** R666：配对请求、连接超时（秒） */
export const PAIR_TIMEOUT_MS = 15_000;
export const HEARTBEAT_MS = 10_000;
export const DEFAULT_SERVER = "http://127.0.0.1:3220";
/** 服务器用这两个关闭码表示令牌不对 / 已在网页上断开：不再重连。 */
export const CLOSE_BAD_TOKEN = 4401;
export const CLOSE_REVOKED = 4403;
/** R666：同一台电脑又连上来一个（同一份配置开了两个运行器），服务器把旧的这条用 4409 断开：不再重连 */
export const CLOSE_REPLACED = 4409;

// @意图#R957(2026-11-24): 短断不杀活。断线主因是 Mac 睡眠/DarkWake 唤醒（见知识库「运行器断线跟进」），
// 醒来 2 秒就重连；以前一断就 killAll，任务白干。现在给一个宽限期：命令继续跑，发不出去的
// 输出/结果按调用 id 攒着，重连后补发；宽限到点还没连上才杀。停止/吊销/顶掉仍照旧立即杀。
export const RESUME_GRACE_MS = 60_000;
/** 只保这些「有确定结果」的调用；浏览器/搜索/上传/选目录不保。powershell 是 Windows 上的 bash。 */
export const RESUMABLE_OPS = new Set(["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"]);
/** 攒输出的上限（每个调用）：超了丢最旧的输出，结果一定留。 */
export const RESUME_BUFFER_BYTES = 256 * 1024;

// @意图#R952(2026-11-24): 运行器自己的事件循环卡顿监测（只观测）。
// 心跳是 setInterval 发的，本进程卡住就发不出去，服务器那边会按超时判离线；
// 断开日志里带上自己的卡顿值，才能和服务器日志对照出是谁卡住。
export function loopLagMonitor(everyMs = 1_000) {
  let last = Date.now(), lag = 0, max = 0, stopped = false;
  const drift = () => (stopped ? 0 : Math.max(0, Date.now() - last - everyMs));
  const timer = setInterval(() => { lag = drift(); if (lag > max) max = lag; last = Date.now(); }, everyMs);
  timer.unref?.();
  return { lagMs: () => Math.max(lag, drift()), maxMs: () => Math.max(max, drift()), stop: () => { stopped = true; clearInterval(timer); } };
}

// @意图#R666(2026-10-29): 默认目录可用 AGENT_RUNNER_HOME 换（测试、开机自启的副本用）；不设时和原来一样是 ~/.agent-runner/config.json
export const configPath = () => process.env.AGENT_RUNNER_CONFIG || path.join(runnerHome(), "config.json");
/** R758：这台电脑固定的共享资料库（程序自己管理，不提供修改入口）；测试可用 AGENT_RUNNER_HOME 隔离。 */
export const libraryDir = (env = process.env) => path.join(runnerHome(env), "library");

const stamp = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });
const say = (s) => console.log(`[${stamp()}] ${s}`);

// @意图#R636(2026-10-27): 令牌文件权限 600、目录 700
// @意图-b2mthu(2026-12-07): 改成原子写——先写同目录的临时文件、fsync、再 rename 覆盖。
// 原来直接 writeFileSync 覆盖：写到一半失败（例如云电脑的数据盘满了）会把原配置截成 0 字节，
// 之后即使腾出空间也连不上、只能重新配对（2026-12-07 真机 e2e 踩到）。现在失败时原文件逐字不变，临时文件清掉。
export function saveConfig(cfg, file = configPath()) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}`);
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(cfg, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉就算了，原配置没动 */ }
    throw e;
  }
}
// @意图#R666(2026-10-29): 提示改成现在网页上的位置（输入框下面「我的电脑」那一行），不再说「连接电脑」；配置文件坏了说清楚怎么办
export function loadConfig(file = configPath()) {
  if (!existsSync(file)) throw new Error(`还没配对：没有 ${file}。先在网页上 bot 的私聊里点输入框下面「我的电脑」那一行，复制里面的命令运行。`);
  const text = readFileSync(file, "utf8");
  try { return JSON.parse(text); }
  catch { throw new Error(`配置文件坏了：${file}。删掉它（rm "${file}"），再回网页拿新配对码重新配对。`); }
}

// @意图#R666(2026-10-29): pair 默认配完直接 start：--start 照样认（老命令），--no-start 只配对；--autostart / --no-autostart 跳过「开机自动连上？」的提问；
// uninstall --purge 连配置一起删；--version / -v 打版本
// @意图#R663(2026-10-29): 认 --start（只对 pair 有意义，不带值）
export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const out = { cmd: cmd === "--version" || cmd === "-v" ? "version" : cmd === "--help" || cmd === "-h" ? "help" : cmd, positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--dir") out.dir = rest[++i];
    else if (a === "--server") out.server = rest[++i];
    else if (a === "--name") out.name = rest[++i];
    else if (a === "--start") out.start = true;
    else if (a === "--no-start") out.start = false;
    else if (a === "--autostart") out.autostart = true;
    else if (a === "--no-autostart") out.autostart = false;
    else if (a === "--purge") out.purge = true;
    else if (a === "--replace") out.replace = true;
    else if (a === "--platform") {
      const v = rest[++i];
      if (v === undefined) throw new Error("--platform 后面要跟平台标识（例如 dev）");
      out.platform = v;
    }
    else if (a.startsWith("--platform=")) out.platform = a.slice("--platform=".length);
    else if (a.startsWith("--")) throw new Error(`不认识的参数 ${a}`);
    else out.positional.push(a);
  }
  return out;
}

/** R666：Node 太低时的大白话（bin 入口在加载别的代码之前也用同样的话） */
export const nodeTooOld = (v) => `需要 Node 22 或更新，你这台电脑上是 ${v}。\n（上面如果有几行英文 npm warn EBADENGINE，说的就是这个，不用管它。）\n去 https://nodejs.org 下载 LTS 版装上（Mac 选 .pkg 安装包），装好后关掉终端重新打开，再运行同一条命令。`;
// @意图#R666(2026-10-29): 版本太低的提示改成大白话（怎么装、英文警告不用管）
function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22 || typeof WebSocket === "undefined") throw new Error(nodeTooOld(process.versions.node));
}

export const PICK_PROMPT = "选择要授权给 bot 的文件夹";
export const PICK_SCRIPT = `POSIX path of (choose folder with prompt "${PICK_PROMPT}")`;
/** Windows 上的弹窗脚本：系统自带的 .NET 文件夹选择框，不需要任何额外安装。 */
export const PICK_SCRIPT_WIN = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
  `$d.Description = '${PICK_PROMPT}'`,
  "$d.ShowNewFolderButton = $true",
  "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
].join("\n");
/** R640：这个 bot 在对照表里没有目录时，调用一律回这句。 */
// @意图#R666(2026-10-29): 「右栏」是 R663 以前的位置，改成输入框下面「我的电脑」那一行（和服务器 devices.ts 的 NO_DIR 一字不差）
export const NO_DIR = "还没给这个 bot 选目录，请在这个 bot 的私聊里点输入框下面「我的电脑」那一行，再点「选择目录」";
export const PICK_ONLY_MAC = "只支持 Mac 和 Windows：选目录的窗口只在 Mac / Windows 上弹";
/** R640：pair 带了 --dir 时的提示（不报错，照常配对，目录不用）。 */
export const PAIR_DIR_IGNORED = "目录请连上后在每个 bot 的私聊里选（--dir 已不用，这次没用它）";
/** @意图-m6pf6r(2026-12-24): 老服务器（配对响应没平台名）且本机没平台档案时的提示。 */
export const OLD_SERVER_PLATFORM_HINT = "这台服务器还是旧版（配对响应没带平台名）：先按单平台方式连上，服务器升级后再重新配一次就能用多平台。";

/** 配置里的 bot→目录 对照表。只认 bot_dirs 里值是非空字符串的条目；老格式的单一 dir 直接忽略（所有 bot 都没有目录）。 */
// @意图#R640(2026-10-27): king 定乙：没有默认目录；老配置的 dir 不迁成任何 bot 的目录
export function botDirsOf(cfg) {
  const out = {};
  const m = cfg && typeof cfg.bot_dirs === "object" && cfg.bot_dirs !== null && !Array.isArray(cfg.bot_dirs) ? cfg.bot_dirs : {};
  for (const [bot, dir] of Object.entries(m)) if (bot && typeof dir === "string" && dir) out[bot] = dir;
  return out;
}

/**
 * Mac 上弹系统「选文件夹」窗口。选了返回 POSIX 路径；点取消返回 null；signal 中止时关掉窗口进程并抛 AbortError；
 * 弹不出来（比如没有图形界面）抛错。
 */
// @意图#R640(2026-10-27): 弹不出来时不再提 --dir（pair 不收 --dir 了）
// @意图#R639(2026-10-27): 改成网页点「选择目录」时调用；服务器超时发 abort 要能关掉弹窗进程
// @意图#R637(2026-10-27): 不写 --dir 时用 osascript 弹系统选文件夹窗口（king 定）；取消和弹不出来分开报
export function pickDirMac({ signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile("osascript", ["-e", PICK_SCRIPT], { encoding: "utf8", signal }, (err, stdout, stderr) => {
      if (!err) {
        const p = String(stdout).trim();
        return p ? resolve(p) : resolve(null);
      }
      if (signal?.aborted || err.name === "AbortError") return reject(Object.assign(new Error("已中止"), { name: "AbortError" }));
      if (/-128|User canceled|用户已取消/.test(String(stderr))) return resolve(null);
      const why = String(stderr).trim() || err.message;
      reject(new Error(`弹不出选文件夹的窗口（${why}）`));
    });
  });
}

/** 检查授权目录：存在、换成真实路径、是目录、不是磁盘根目录。返回真实路径。 */
// @意图#R640(2026-10-27): 每个 bot 选的目录都走这套检查

/**
 * Windows 上弹系统「选文件夹」窗口（.NET FolderBrowserDialog，系统自带，不用装任何东西）。
 * 选了返回路径；点取消返回 null；signal 中止时 taskkill 关掉窗口并抛 AbortError；弹不出来（没有桌面会话）抛错。
 */
// @意图#R716(2026-11-02): Windows 客户是小白，不能要求装 Git Bash，也不能靠手填路径；弹窗用系统自带的 .NET 窗口
export function pickDirWindows({ signal, spawn: spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const b64 = Buffer.from(PICK_SCRIPT_WIN + "\n", "utf16le").toString("base64");
    // 带 -STA：FolderBrowserDialog 要求单线程公寓；不带 -NonInteractive：要的就是交互窗口
    const child = spawnFn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", b64], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const settle = (fn, v) => { if (!settled) { settled = true; signal?.removeEventListener("abort", onAbort); fn(v); } };
    const killIt = () => {
      if (child.pid) { try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* 已退出 */ } }
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    };
    const onAbort = () => { killIt(); settle(reject, Object.assign(new Error("已中止"), { name: "AbortError" })); };
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener("abort", onAbort, { once: true }); }
    child.stdout?.on("data", (d) => { outChunks.push(d); });
    child.stderr?.on("data", (d) => { errChunks.push(d); });
    child.on("error", (e) => settle(reject, new Error(`弹不出选文件夹的窗口（${e?.message ?? e}）`)));
    child.on("close", () => {
      const out = Buffer.concat(outChunks).toString("utf8");
      const err = Buffer.concat(errChunks).toString("utf8");
      const picked = out.trim();
      if (picked) return settle(resolve, picked);
      const why = err.trim().split("\n")[0].trim();
      if (why) return settle(reject, new Error(`弹不出选文件夹的窗口（${why}）`));
      settle(resolve, null); // 点了取消：对话框没点确定，没有输出
    });
  });
}

// @意图#R639(2026-10-27): 配对时的 --dir 和网页上选的目录走同一套检查
export async function checkDir(dir) {
  const real = await fs.realpath(path.resolve(dir)).catch((e) => {
    // @意图-mnb4pu(2026-12-24): 没权限和不存在分开说人话。
    if (e && (e.code === "EACCES" || e.code === "EPERM")) throw new Error(`没有权限访问这个目录：${dir}`);
    throw new Error(`工作目录不存在：${dir}`);
  });
  let st;
  try { st = statSync(real); } catch { throw new Error(`没有权限访问这个目录：${dir}`); }
  if (!st.isDirectory()) throw new Error(`工作目录不是目录：${dir}`);
  return real;
}

/** @意图-mnb4pu(2026-12-24): verify_dir 带 root（共享资料库根）时用：两边 checkDir 都 realpath 过了，看目标是否在根以内（含等于）。 */
export function isInsideDir(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** @意图-mnb4pu(2026-12-24): 能力位（hello 的 caps）——verify_dir 支持带 root 的共享目录根边界校验。 */
export const DIR_ROOT_CAP = "dir_root";

/** 配对：用一次性配对码换长期令牌，存进本地配置。不选目录（连上后在每个 bot 的私聊里选）；带了 dir 不报错、不用，返回 dirIgnored。 */
// @意图#R640(2026-10-27): 去掉 --dir：带了只提示「目录请连上后在每个 bot 的私聊里选」，照常配对；配置里 bot_dirs 是空表、不再有 dir
// @意图#R639(2026-10-27已废弃): 配对不弹窗、不要求目录（king 定乙）；--dir 还能用，给了就照旧检查；没给 config.dir 为空（R640 去掉 --dir）
// @意图#R637(2026-10-27已废弃): Mac 上没写 --dir 就弹窗选目录、取消不请求服务器（R639 改成连上后在网页上选）
// @意图#R636(2026-10-27): 配对码一次性、5 分钟有效（服务器判断）；授权目录先换成真实路径再存
// @意图#R666(2026-10-29): 配对码可以写成「码@服务器」（code 里带 @ 时拆开，见 parsePairTarget；显式给了 server 就用 server）；15 秒超时；
// 连不上、服务器回错都翻成大白话（explainNetError / explainPairFailure）；缺码的提示不再写 runner.mjs
// @意图-m6pf6r(2026-12-24): 平台标识改服务器固定值：不用 --platform，读 /devices/pair 响应的 platform 自动建 platforms/<name>/config.json。
//   响应没 platform = 老服务器：本机无平台档案→旧单配置＋提示；本机已有平台档案→报错先升服务器。
export async function pair({ code, dir, server, name = os.hostname(), timeoutMs = PAIR_TIMEOUT_MS, replace = false, blockOldServer = false, rootEnv = process.env }, file = null) {
  const target = parsePairTarget(code, server);
  const givenFile = file;
  const existingGiven = givenFile !== null && existsSync(givenFile) ? loadConfig(givenFile) : null;
  if (existingGiven?.token && existingGiven.server && existingGiven.server !== target.server && !replace) {
    throw new Error(`这台电脑已经连着另一台服务器（设备 ${existingGiven.device_id ?? "未知"}，服务器 ${existingGiven.server}）。\n直接运行 ${progName()} start 就能用原来的连接。\n确定换成 ${target.server} 时，再在配对命令最后加上 --replace。`);
  }
  checkNode();
  const t = parsePairTarget(code, server);
  if (!t.code) throw new Error(`缺配对码：${progName()} pair <配对码>@<服务器地址>（请从网页上原样复制整条命令）`);
  let r;
  try {
    r = await fetch(`${t.server}/devices/pair`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: t.code, name, os: `${process.platform} ${os.release()}` }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) { throw new Error(explainNetError(e, t.server, timeoutMs)); }
  const text = await r.text().catch(() => "");
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  if (r.status !== 201 || !body || typeof body.token !== "string") throw new Error(explainPairFailure(r.status, body));
  // @意图-m6pf6r(2026-12-24): 只认服务器在配对响应里给的平台名（不再由用户传 --platform）。
  const platformName = typeof body.platform === "string" && body.platform.trim() !== "" ? validatePlatformId(body.platform) : null;
  if (!platformName && blockOldServer) throw new Error("这台电脑已经有平台档案（多平台模式），但这台服务器还是旧版（配对响应没带平台名）：请先升级服务器，再来重新配一次。");
  const destFile = givenFile ?? (platformName ? platformConfigFile(platformName, rootEnv) : configPath());
  const existing = givenFile !== null ? existingGiven : (existsSync(destFile) ? loadConfig(destFile) : null);
  if (existing?.token && existing.server && existing.server !== target.server && !replace) {
    throw new Error(`这台电脑已经连着另一台服务器（设备 ${existing.device_id ?? "未知"}，服务器 ${existing.server}）。\n直接运行 ${progName()} start 就能用原来的连接。\n确定换成 ${target.server} 时，再在配对命令最后加上 --replace。`);
  }
  const cfg = { server: t.server, device_id: body.device_id, token: body.token, name, bot_dirs: {} };
  if (platformName) cfg.platform = platformName;
  saveConfig(cfg, destFile);
  return { deviceId: body.device_id, file: destFile, server: t.server, dirIgnored: dir !== undefined && dir !== null && dir !== "", platform: platformName, oldServer: !platformName };
}

// @意图-zze7p2(2026-12-23): 总管带起的子运行器收到 self_update 时，不自作主张各装各的：交给总管统一更新一次，
//   总管回 supervisor_update_result（同一 id）。返回 { ok, version?, error? }。
export function requestSupervisorUpdate({ timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    if (process.env.AGENT_RUNNER_SUPERVISED !== "1" || typeof process.send !== "function") { resolve({ ok: false, error: "不在总管下，不能向总管要升级" }); return; }
    const id = `upd-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    let finished = false;
    const cleanup = () => { clearTimeout(timer); process.off("message", onMsg); };
    const onMsg = (m) => {
      if (!m || m.type !== "supervisor_update_result" || m.id !== id) return;
      finished = true; cleanup(); resolve(m);
    };
    const timer = setTimeout(() => { if (!finished) { cleanup(); resolve({ ok: false, error: "总管升级超时" }); } }, timeoutMs);
    timer.unref?.();
    process.on("message", onMsg);
    try { process.send({ type: "supervisor_update", id }); }
    catch (e) { cleanup(); resolve({ ok: false, error: e?.message ?? String(e) }); }
  });
}

const isLoopback = (h) => h === "localhost" || /^127\./.test(h) || h === "[::1]" || h === "::1";
/**
 * 「码@服务器」拆成 { code, server }（R666）：@ 后面没写 http:// / https:// 时默认 https，localhost、127.x、[::1] 用 http；可以带端口、路径；
 * 去掉末尾的 /。显式给了 server（--server）就用它；没 @ 也没 --server 用 DEFAULT_SERVER（老行为）。地址看不懂、带 ? # 或账号密码就报错。
 */
// @意图#R666(2026-10-29): 配对码里带服务器信息（king 定一甲：码@域名），命令里不用再写 --server；老写法 pair 码 --server 地址照样能用
export function parsePairTarget(raw, server) {
  const s = String(raw ?? "").trim();
  const at = s.indexOf("@");
  const code = (at < 0 ? s : s.slice(0, at)).trim();
  const where = at < 0 ? "" : s.slice(at + 1).trim();
  if (server) return { code, server: String(server).trim().replace(/\/+$/, "") };
  if (!where) return { code, server: DEFAULT_SERVER };
  const explicit = /^https?:\/\//i.test(where);
  let u;
  try { u = new URL(explicit ? where : `https://${where}`); }
  catch { throw new Error(`配对码后面的服务器地址看不懂：${where}。请从网页上原样复制整条命令。`); }
  if (u.search || u.hash || u.username || u.password) throw new Error(`服务器地址不能带 ? # 或账号密码：${where}。请从网页上原样复制整条命令。`);
  if (!explicit && isLoopback(u.hostname)) u.protocol = "http:";
  return { code, server: `${u.origin}${u.pathname}`.replace(/\/+$/, "") };
}

const hostOf = (server) => { try { return new URL(server).host; } catch { return server; } };
/** fetch 失败（连不上）翻成大白话：找不到、没开、证书、超时、被断开、其他 */
// @意图#R666(2026-10-29): 原来只打一句英文 fetch failed；按 cause.code 分开说（king 定五）
export function explainNetError(e, server, timeoutMs = PAIR_TIMEOUT_MS) {
  const code = String(e?.cause?.code ?? e?.cause?.cause?.code ?? e?.code ?? "");
  const host = hostOf(server);
  if (e?.name === "TimeoutError" || e?.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return `连服务器超时（${Math.round(timeoutMs / 1000)} 秒没回应）：${host}。检查这台电脑能不能上网，或者稍后再试。`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `找不到服务器 ${host}：命令里 @ 后面的地址可能写错了，或者这台电脑没联网。`;
  if (code === "ECONNREFUSED") return `连不上服务器 ${server}：服务器没开，或者地址、端口不对。`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|SSL/.test(code)) return `服务器 ${host} 的 https 证书有问题（${code}）：可能证书过期了，或者网络在拦截。请告诉服务器的管理员。`;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return `和服务器 ${host} 的连接被断开了：稍后再试；一直这样请检查代理或网络。`;
  return `连不上服务器 ${server}（${code || e?.message || "未知原因"}）：检查网络和命令里的地址。`;
}

/** R666：服务器回的错误码（/devices/pair 返回的 code）对应的大白话 */
export const PAIR_ERR = {
  bad_code: "配对码不对：请从网页上原样复制整条命令再运行（码只能用一次，5 分钟有效）。",
  used: "这个配对码已经用过了：回网页点「换一个码」，再复制新命令运行。",
  replaced: "这个配对码已经作废了（网页上换过新码）：请复制网页上最新的那条命令运行。",
  expired: "配对码过期了（5 分钟有效）：回网页点「换一个码」，再复制新命令运行。",
  bad_input: "命令不完整：请从网页上原样复制整条命令再运行。",
};
const NOT_HUB = (status) => `这个地址不是 agent-hub 服务器（回了 ${status}）：检查命令里 @ 后面的地址，请从网页上原样复制整条命令。`;
/** 配对请求回的不是 201：先看服务器给的 code，老服务器没 code 就按状态码猜；回的不是 JSON 多半不是 agent-hub */
// @意图#R666(2026-10-29): 400/410/409/404/405/非 JSON/5xx 各给一句（king 定五）
export function explainPairFailure(status, body) {
  if (body && typeof body === "object" && PAIR_ERR[body.code]) return `配对失败：${PAIR_ERR[body.code]}`;
  if (status === 404 || status === 405) return `配对失败：${NOT_HUB(status)}`;
  if (status >= 500) return `配对失败：服务器出错了（${status}），稍后再试。`;
  if (!body || typeof body !== "object") return `配对失败：${NOT_HUB(status)}`;
  if (status === 410) return `配对失败：${PAIR_ERR.expired}`;
  if (status === 400) return `配对失败：${PAIR_ERR.bad_code}`;
  return `配对失败（${status}）：${body.error ?? "未知原因"}`;
}

/** 整个命令出错时打给人看的话：权限不够（多半用 sudo 跑过）单独说怎么修，别的原样 */
// @意图#R666(2026-10-29): EACCES / EPERM 提示别用 sudo + chown（king 定五）
export function explainError(e) {
  const code = e?.code;
  if (code === "EACCES" || code === "EPERM") {
    const p = e.path ? String(e.path) : runnerHome();
    const dir = p.startsWith(runnerHome()) ? runnerHome() : path.dirname(p);
    return `权限不够，写不了 ${p}：别用 sudo 运行这个命令。如果以前用 sudo 跑过，先运行 sudo chown -R "$(whoami)" "${dir}"，再重新运行。`;
  }
  return e?.message ?? String(e);
}

const wsUrlOf = (server) => `${server.replace(/^http/, "ws")}/devices/ws`;

/**
 * 一条连接上的工作：执行工具调用、网页叫弹窗选目录。每个 bot 一个授权目录（对照表），选完新目录，这个 bot 之后的调用只认新目录；已经在跑的不打断。
 * 返回 { onMessage(msg, send), killAll(), botDirs }，startRunner 用它，测试也直接用它（不用起 WebSocket）。
 */
// @意图#R640(2026-10-27): 目录按 bot 分：call 按 bot_id 查对照表，没有就拒绝 NO_DIR；pick_dir 带 bot_id，选完检查后记进对照表、写回配置（600），
// 回 dir_result {id, ok, bot_id, dir}；老配置的单一 dir 忽略
// @意图#R639(2026-10-27已废弃): 目录不再是连接时固定的常量；没目录时 call 一律拒绝；pick_dir 选完检查、写回配置（600）、回 dir_result（R640 改成按 bot 分）
// @意图#R690(2026-11-01): write / edit 带 change_id（服务器记灰字时生成的 auto_id）就在写改成功后存一份改动记录（存失败只记日志）；
// 新消息 change_get {id, change_id} → change_result {id, ok:true, found, record}，不看这个 bot 有没有目录（换了目录也能看旧记录）
// @意图#R729(2026-11-04): 新消息 browser {id, bot_id, action, args} → result（截图或元素清单）、browser_open {id, bot_id} → result（网页点「打开 bot 的浏览器」）；
// 浏览器不看这个 bot 有没有选目录（资料目录在 ~/.agent-runner/browser-profiles/<bot_id>/，和授权目录无关）；断线不关浏览器（重连后接着用）
// @意图#R912(2026-11-20): 多管官方套餐（official.mjs）：登录 / 退出 / 模型请求转发都交给它，令牌只写本机配置；测试可注入 oauth / fetch
export function createSession(cfg, { log = say, platform = process.platform, pickDir = platform === "win32" ? pickDirWindows : pickDirMac, file = configPath(), changes, browser, cloudBrowser, cloudBrowserSocket, search, oauth, modelFetch, mcp: mcpDeps, terminalPty = null } = {}) {
  const searchImpl = search ?? searchWeb; // R751：测试注入，默认真搜
  const official = createOfficial(cfg, { save: () => saveConfig(cfg, file), log, oauth, ...(modelFetch ? { fetchImpl: modelFetch } : {}) });
  const sharedLibrary = libraryDir();
  // @意图-et8xeu(2026-12-14): MCP 服务端跑在用户电脑上：起进程、转发 stdio、代理远程请求、读共享资料库根目录的 mcp.json。
  const mcp = createMcp({ libraryDir: sharedLibrary, log, platform, ...(mcpDeps ?? {}) });
  // @意图-axw6xw(2026-12-21): 长期常驻终端会话（PTY）。测试可注入 terminalPty 假实现。
  const terminals = createTerminalManager({ platform, log, pty: terminalPty, logDir: path.join(path.dirname(file), "terminals") });
  let dirs = botDirsOf(cfg); // bot_id → 工作目录
  let browsers = browser; // R729：每个 bot 一只浏览器，用到时才建
  const browserMgr = () => (browsers ??= createBrowserManager({ log }));
  // @意图-6srgnw(2026-12-17): 云电脑里浏览器由 uid 1001 的宿主进程跑（profile 归它，runner 是 uid 1000 读不到 cookie 文件），
  // 这里只经 unix socket 说话；没这个环境变量＝普通电脑，仍走上面那套本机浏览器的逻辑。
  let cloudBrowserClient = cloudBrowser ?? null;
  const cloudSocket = cloudBrowserSocket !== undefined ? cloudBrowserSocket : cloudBrowserSocketOf();
  const hasCloudBrowser = () => !!cloudBrowserClient || !!cloudSocket;
  const cloudBrowserMgr = () => (cloudBrowserClient ??= createCloudBrowserClient({ socketPath: cloudSocket, log }));
  const jobs = new Map(); // 调用 id → AbortController
  const picks = new Map(); // 弹窗 id → AbortController
  let store = changes; // 改动记录（R690），用到时才建
  const changeStore = () => (store ??= createChangeStore(changesDirFor(file), { log }));
  const recorder = (args) => {
    const id = typeof args?.change_id === "string" ? args.change_id : "";
    if (!CHANGE_ID_RE.test(id)) return undefined;
    return async (info) => {
      try { await changeStore().save(id, buildChangeRecord({ id, ...info })); } catch (e) { log(`改动记录没存上（不影响这次写改）：${e?.message ?? e}`); }
    };
  };

  async function handleChangeGet(send, msg) {
    const record = await changeStore().get(msg.change_id).catch(() => null);
    send({ type: "change_result", id: msg.id, ok: true, found: !!record, ...(record ? { record } : {}) });
  }

  // @意图-axw6xw(2026-12-21): 长期常驻终端的 5 个 op（走普通 call 通道，不跑 runOp；不挂 opBash 的 300 秒超时）。
  async function handleTerminalCall(send, msg, dir) {
    const { id, op, args } = msg;
    try {
      if (op === "terminal_open") {
        const t = terminals.create({ id: String(args?.id ?? ""), name: typeof args?.name === "string" ? args.name : "", cwd: typeof args?.cwd === "string" && args.cwd ? args.cwd : dir, cols: args?.cols, rows: args?.rows });
        send({ type: "result", id, ok: true, terminal: t });
        return;
      }
      if (op === "terminal_list") { send({ type: "result", id, ok: true, terminals: terminals.list() }); return; }
      if (op === "terminal_read") { send({ type: "result", id, ok: true, ...terminals.read(String(args?.id ?? "")) }); return; }
      if (op === "terminal_write") { send({ type: "result", id, ok: true, ...terminals.write(String(args?.id ?? ""), typeof args?.data === "string" ? args.data : "") }); return; }
      if (op === "terminal_stop") { send({ type: "result", id, ok: true, terminal: terminals.stop(String(args?.id ?? "")) }); return; }
      throw new Error(`不认识的终端操作：${op}`);
    } catch (e) { send({ type: "result", id, ok: false, error: e?.message ?? String(e) }); }
  }

  async function handleCall(send, msg) {
    const { id, op, args } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    // R758：任务/这一轮冻结的目录优先；没有就按 bot 当前目录。中途换目录不影响已经发出去的调用。
    const frozen = typeof msg.dir === "string" && msg.dir.trim() ? msg.dir.trim() : undefined;
    let dir = bot ? (frozen ?? dirs[bot]) : undefined;
    if (!dir) { send({ type: "result", id, ok: false, error: NO_DIR }); return; }
    try { dir = await checkDir(dir); } catch (e) { send({ type: "result", id, ok: false, error: e?.message ?? String(e) }); return; }
    if (op === "terminal_open" || op === "terminal_list" || op === "terminal_read" || op === "terminal_write" || op === "terminal_stop") {
      log(`[${bot}] ${op} ${args?.id ?? args?.name ?? ""}`);
      return handleTerminalCall(send, msg, dir);
    }
    const ac = new AbortController();
    jobs.set(id, ac);
    log(`[${bot}] ${op === "bash" ? `bash：${args?.command}` : op === "grep" || op === "find" ? `${op}：${args?.pattern}` : `${op}：${args?.path}`}`);
    try {
      const onChange = op === "write" || op === "edit" ? recorder(args) : undefined;
      const res = await runOp(op, args, dir, { signal: ac.signal, onChange, onData: (d) => send({ type: "output", id, data: Buffer.from(d).toString("base64") }) });
      if (ac.signal.aborted) send({ type: "result", id, ok: false, error: "已中止" });
      else send({ type: "result", id, ok: true, ...res });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    } finally {
      jobs.delete(id);
    }
  }

  /** R823：文件内容走一次性 HTTP 票据，WS 只回附件元数据；断线/停止会中止上传。 */
  async function handleFileUpload(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    const ac = new AbortController(); jobs.set(id, ac);
    log(`[${bot}] 上传文件：${msg.args?.path ?? ""}`);
    try {
      const attachment = await uploadLocalFile({ server: cfg.server, upload: msg.args?.upload, path: msg.args?.path,
        root: dirs[bot] ?? sharedLibrary, signal: ac.signal, maxBytes: msg.args?.max_bytes });
      if (ac.signal.aborted) send({ type: "result", id, ok: false, error: "已中止" });
      else send({ type: "result", id, ok: true, attachment });
    } catch (e) { send({ type: "result", id, ok: false, error: e?.message ?? String(e) }); }
    finally { jobs.delete(id); }
  }

  // @意图-q6kvzh(2026-11-26): 服务器→电脑下载；文件内容走一次性 HTTP 票据，WS 只传指令与结果，落点限在共享资料库。
  async function handleFileDownload(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    const ac = new AbortController(); jobs.set(id, ac);
    log(`[${bot}] 下载文件：${msg.args?.path || msg.args?.name || msg.args?.attachment_id || ""}`);
    try {
      const got = await downloadToLibrary({ server: cfg.server, download: msg.args?.download, path: msg.args?.path, name: msg.args?.name,
        root: sharedLibrary, signal: ac.signal, maxBytes: msg.args?.max_bytes });
      if (ac.signal.aborted) send({ type: "result", id, ok: false, error: "已中止" });
      else send({ type: "result", id, ok: true, ...got });
    } catch (e) { send({ type: "result", id, ok: false, error: e?.message ?? String(e) }); }
    finally { jobs.delete(id); }
  }

  // @意图#R729(2026-11-04): bot 用浏览器：全部自动允许（不弹卡）；打字只记字数（可能是密码）
  async function handleBrowser(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    const action = typeof msg.action === "string" ? msg.action : "";
    const args = msg.args && typeof msg.args === "object" ? msg.args : {};
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    log(`[${bot}] 浏览器：${action}${action === "open" ? ` ${args.url ?? ""}` : action === "type" ? `（${String(args.text ?? "").length} 个字）` : ""}`);
    try {
      let res;
      if (hasCloudBrowser()) {
        // @意图-6srgnw(2026-12-17): 云电脑上的浏览器自动化——和用户在「云电脑浏览器」窗口里用的是同一只浏览器/同一份登录态
        // @意图-ynht6j(2026-12-24): 云电脑录像的 record_stop 要等 ffmpeg 编码（同本机 150 秒）。
        const timeoutMs = action === "record_stop" ? 150_000 : action === "open" || action === "tab_new" ? 60_000 : 30_000;
        const r = await cloudBrowserMgr().call("bot_run", { bot_id: bot, action, args }, { timeoutMs });
        const { id: _i, ok: _o, ...rest } = r;
        res = rest;
      } else res = await browserMgr().run(bot, action, args);
      send({ type: "result", id, ok: true, ...res });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }
  // @意图-6srgnw(2026-12-17): 网页「云电脑浏览器」窗口的指令（打开/输入/关闭/列标签）——经云电脑浏览器宿主执行；
  // 只有云电脑环境的运行器有这个能力（本机运行器回明确中文）；输入内容只记动作类型，不把文字写日志。
  async function handleCloudBrowser(send, msg) {
    const { id } = msg;
    const action = typeof msg.action === "string" ? msg.action : "";
    const args = msg.args && typeof msg.args === "object" ? msg.args : {};
    log(`[cloud-browser] ${action}${action === "input" ? ` ${String(args.kind ?? "")}` : ""}`);
    if (!hasCloudBrowser()) { send({ type: "result", id, ok: false, error: CLOUD_BROWSER_UNAVAILABLE }); return; }
    try {
      let r;
      if (action === "open") r = await cloudBrowserMgr().call("viewer_open", { ...(typeof args.url === "string" && args.url ? { url: args.url } : {}) }, { timeoutMs: 60_000 });
      else if (action === "input") r = await cloudBrowserMgr().call("viewer_input", args, { timeoutMs: 15_000 });
      else if (action === "close") r = await cloudBrowserMgr().call("viewer_close", {}, { timeoutMs: 10_000 });
      else if (action === "tabs") r = await cloudBrowserMgr().call("tabs", {}, { timeoutMs: 10_000 });
      else throw new Error(`不认识的云电脑浏览器动作：${action}`);
      const { id: _i, ok: _o, ...rest } = r;
      send({ type: "result", id, ok: true, ...rest });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }
  // @意图#R751(2026-11-07): 联网搜索：不看 bot 有没有选目录（搜索不碰文件）；按本机配置选 provider，key 只在这台电脑上
  async function handleSearch(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    const query = typeof msg.args?.query === "string" ? msg.args.query : "";
    log(`[${bot}] 搜索：${query}`);
    try {
      const oneShot = typeof msg.args?.provider === "string"
        ? { provider: msg.args.provider, apiKey: msg.args.apiKey, endpoint: msg.args.endpoint }
        : null;
      const r = await searchImpl(query, { count: msg.args?.count, ...(oneShot ? { ...oneShot, raw: true } : { search: cfg.search }) });
      send({ type: "result", id, ok: true, provider: r.provider, results: r.results, cached: r.cached === true });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }
  // 网页保存搜索配置：key 只写本机配置文件，不回显；服务器只拿 provider/hasKey 状态
  async function handleSearchConfig(send, msg) {
    const { id } = msg;
    try {
      cfg.search = cleanSearchConfig(msg.config);
      saveConfig(cfg, file);
      log(`搜索配置已保存：${cfg.search.provider}${cfg.search.apiKey ? "（有 key）" : ""}`);
      send({ type: "result", id, ok: true, ...searchConfigStatus(cfg.search) });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }

  // @意图#R729(2026-11-04): 网页点「打开 bot 的浏览器」：在这台电脑上弹出有窗口的浏览器（后台的换成有窗口的，恢复打开的网址）
  async function handleBrowserOpen(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    try {
      const r = await browserMgr().openHeaded(bot);
      send({ type: "result", id, ok: true, bot_id: bot, already: !!r.already, urls: r.urls ?? [] });
    } catch (e) {
      send({ type: "result", id, ok: false, bot_id: bot, error: e?.message ?? String(e) });
    }
  }

  // R758：服务器同步 bot 当前绑定。dir 空 = 用固定共享资料库；自定义路径来自本机选目录或服务器已保存的值。
  async function handleSetBinding(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    try {
      const wanted = typeof msg.dir === "string" && msg.dir.trim() ? msg.dir.trim() : sharedLibrary;
      if (wanted === sharedLibrary) mkdirSync(sharedLibrary, { recursive: true, mode: 0o700 });
      const real = await checkDir(wanted);
      dirs = { ...dirs, [bot]: real };
      cfg.bot_dirs = { ...dirs };
      saveConfig(cfg, file);
      send({ type: "result", id, ok: true, bot_id: bot, dir: real });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }

  // R773：bot 软删除时解除本机绑定；只删配置里的对应关系，绝不动真实目录。
  function handleRemoveBinding(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "result", id, ok: false, error: "缺 bot_id" }); return; }
    const next = { ...dirs };
    delete next[bot];
    dirs = next;
    cfg.bot_dirs = { ...dirs };
    saveConfig(cfg, file);
    send({ type: "result", id, ok: true, bot_id: bot });
  }

  async function handlePick(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    if (!bot) { send({ type: "dir_result", id, ok: false, error: "缺 bot_id" }); return; }
    if (platform !== "darwin" && platform !== "win32") { send({ type: "dir_result", id, ok: false, bot_id: bot, error: PICK_ONLY_MAC }); return; }
    const ac = new AbortController();
    picks.set(id, ac);
    log(`网页上给 bot ${bot} 点了选择目录：请在弹出的窗口里选文件夹`);
    try {
      const picked = await pickDir({ signal: ac.signal });
      if (ac.signal.aborted) return; // 服务器那边已经按超时处理了
      if (!picked) { log("没换目录（点了取消）"); send({ type: "dir_result", id, ok: false, bot_id: bot, cancelled: true }); return; }
      const real = await checkDir(picked);
      dirs = { ...dirs, [bot]: real };
      cfg.bot_dirs = { ...dirs };
      delete cfg.dir; // 老格式的单一 dir 不再写回
      saveConfig(cfg, file);
      log(`bot ${bot} 的授权目录换成 ${real}`);
      send({ type: "dir_result", id, ok: true, bot_id: bot, dir: real });
    } catch (e) {
      if (ac.signal.aborted) { log("选目录超时，窗口已关掉"); return; }
      send({ type: "dir_result", id, ok: false, bot_id: bot, error: e?.message ?? String(e) });
    } finally {
      picks.delete(id);
    }
  }

  // @意图-yscjnc(2026-12-21): 网页版目录浏览器——只读列目录（只给名字和类型，不读文件内容）＋选目录前复核。
  async function handleBrowseDir(send, msg) {
    const { id } = msg;
    const bot = typeof msg.bot_id === "string" ? msg.bot_id : "";
    try {
      const explicit = typeof msg.path === "string" && msg.path.trim() ? msg.path.trim() : "";
      const wanted = explicit || (bot && dirs[bot] ? dirs[bot] : os.homedir());
      try {
        const r = await browseDirectory(wanted, { showHidden: msg.showHidden === true, platform });
        send({ type: "result", id, ok: true, ...r });
      } catch (e) {
        // 没显式传路径、bot 旧目录已不存在（被删/换电脑）：回落到用户主目录，别让弹窗一开就报错
        if (explicit || wanted === os.homedir()) throw e;
        const r = await browseDirectory(os.homedir(), { showHidden: msg.showHidden === true, platform });
        send({ type: "result", id, ok: true, ...r });
      }
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }

  async function handleVerifyDir(send, msg) {
    const { id } = msg;
    try {
      const p = typeof msg.path === "string" ? msg.path.trim() : "";
      if (!p) throw new Error("缺目录路径");
      const real = await checkDir(p);
      // @意图-mnb4pu(2026-12-24): 带 root（共享资料库根）时只准根以内（两边都 realpath 过，符号链接越界也拦）。
      const root = typeof msg.root === "string" ? msg.root.trim() : "";
      if (root) {
        const realRoot = await checkDir(root);
        if (!isInsideDir(real, realRoot)) throw new Error(`只能选共享资料库以内的目录（${realRoot}），不能选外面的：${real}`);
      }
      try { await fs.access(real, fs.constants.R_OK | fs.constants.X_OK); } catch { throw new Error(`没有权限访问这个目录：${p}`); }
      send({ type: "result", id, ok: true, dir: real });
    } catch (e) {
      send({ type: "result", id, ok: false, error: e?.message ?? String(e) });
    }
  }

  return {
    get botDirs() { return { ...dirs }; },
    /** R912：这台电脑登录了哪些官方套餐（hello 报给服务器；不带令牌） */
    officialStatus() { return official.status(); },
    /** R690：清掉 30 天前的改动记录（startRunner 启动时调一次） */
    cleanChanges() { return changeStore().clean(true).catch(() => 0); },
    onMessage(msg, send) {
      if (msg.type === "call") return handleCall(send, msg);
      if (msg.type === "set_binding") return handleSetBinding(send, msg);
      if (msg.type === "remove_binding") return handleRemoveBinding(send, msg);
      if (msg.type === "pick_dir") return handlePick(send, msg);
      if (msg.type === "browse_dir") return handleBrowseDir(send, msg); // @意图-yscjnc
      if (msg.type === "verify_dir") return handleVerifyDir(send, msg); // @意图-yscjnc
      if (msg.type === "change_get") return handleChangeGet(send, msg);
      if (msg.type === "browser") return handleBrowser(send, msg); // R729
      if (msg.type === "cloud_browser") return handleCloudBrowser(send, msg); // @意图-6srgnw
      if (msg.type === "file_upload") return handleFileUpload(send, msg); // R823
      if (msg.type === "download") return handleFileDownload(send, msg); // 意图-q6kvzh
      if (msg.type === "browser_open") return handleBrowserOpen(send, msg); // R729
      if (msg.type === "search") return handleSearch(send, msg); // R751
      if (msg.type === "search_config") return handleSearchConfig(send, msg); // R751
      if (official.handles(msg.type)) return official.onMessage(msg, send); // R912
      if (mcp.handles(msg.type)) return mcp.onMessage(msg, send); // @意图-et8xeu：MCP 的 13 条消息
      if (msg.type === "abort") { jobs.get(msg.id)?.abort(); picks.get(msg.id)?.abort(); official.abort(msg.id); mcp.abort(msg.id); }
      return undefined;
    },
    killAll() {
      mcp.killAll(); // @意图-et8xeu：断线/退出时杀光所有 MCP 服务端进程（管道断了不能续传）
      official.killAll(); // R912
      for (const ac of jobs.values()) ac.abort();
      for (const ac of picks.values()) ac.abort();
      jobs.clear();
      picks.clear();
    },
    /** @意图-axw6xw: 进程退出/令牌作废/被顶掉时把常驻终端全部停掉（普通断线不杀，重连还能接着用）。 */
    closeTerminals() { terminals.closeAll(); },
    /** R729：运行器退出时关掉所有 bot 的浏览器 */
    closeBrowsers() { return browsers ? browsers.closeAll() : Promise.resolve(); },
    /** @意图-6srgnw(2026-12-17): 订阅云电脑浏览器宿主主动推来的事件（画面帧/标签页变化/关闭）；非云电脑环境返回空操作 */
    watchCloudBrowser(fn) { return hasCloudBrowser() ? cloudBrowserMgr().onEvent(fn) : () => {}; },
    /** @意图-6srgnw(2026-12-17): 停运行器时让云电脑浏览器宿主关掉浏览器（尽力而为） */
    closeCloudBrowser() { return cloudBrowserClient ? cloudBrowserClient.call("close_all", {}, { timeoutMs: 3000 }).catch(() => {}) : Promise.resolve(); },
    /** @意图-et8xeu(2026-12-14)：这台电脑上有哪些 MCP 服务端（hello / 心跳报名字；完整配置等服务器用 mcp_config 来要） */
    mcpServerNames() { return mcp.serverNames(); },
    /** @意图-et8xeu(2026-12-14)：启动时读一次 mcp.json 并盯着它变（变了发 mcp_servers_changed） */
    startMcpWatch(send) { return mcp.watchConfig(send); },
    stopMcpWatch() { mcp.stopWatch(); },
    /** @意图-et8xeu(2026-12-14)：连接一断就杀光 MCP 服务端进程（管道断了不能挂起续传，跟普通调用不一样） */
    killMcp() { mcp.killAll(); },
  };
}

/**
 * 连服务器并执行转发来的工具调用。断线会自动重连（不重放旧调用）；令牌不对或网页上断开了就停。
 * 返回 { stop, done }：stop() 立刻断开并杀掉正在跑的命令。
 */
// @意图#R666(2026-10-29): hello 多报 runner_version（网页提示有新版本）和 autostart（是不是开机自启起的，网页据此给升级命令）；
// 服务器用 4409 顶掉这条（同一份配置又开了一个）：不再重连、结束（"replaced"）；连不上时只在第一次和之后每 30 次打一行，开机自启没网时日志不刷屏；
// 连上那句不再说「右栏」，开机自启时不说「按 Ctrl-C」
// @意图#R729(2026-11-04): hello 和心跳多报浏览器装没装（browser: {installed, version}），网页抽屉据此显示「未安装」和安装命令；装好后不用重启，下一次心跳就更新；
// 停掉时关掉所有 bot 的浏览器
// @意图#R640(2026-10-27): hello 报 bot→目录 对照表（bot_dirs），不再报单一 dir
// @意图#R639(2026-10-27): 没目录也能连上；目录由 createSession 管（网页上选完马上生效），重连时 hello 带当前目录
// @意图#R636(2026-10-27): 前台运行、心跳、执行工具调用；断线时杀掉正在跑的命令，重连后不重放
export function startRunner(cfg, { log = say, retryMs = 2000, platform = process.platform, pickDir = platform === "win32" ? pickDirWindows : pickDirMac, file = configPath(), background = process.env.AGENT_RUNNER_LAUNCHD === "1", autostartVersion = background ? RUNNER_VERSION : null, selfUpdate: selfUpdateFn, resumeGraceMs = RESUME_GRACE_MS } = {}) {
  checkNode();
  let fails = 0;
  const session = createSession(cfg, { log, pickDir, platform, file });
  // @意图-6srgnw(2026-12-17): 云电脑浏览器的画面帧/标签页变化由宿主主动推，这里转成 WS 消息给服务器（不带 id，服务端按订阅转发给网页）
  const stopCloudWatch = session.watchCloudBrowser((ev) => { if (ws && ws.readyState === WebSocket.OPEN) send(ws, { type: "cloud_browser_event", ...ev }); });
  void session.cleanChanges(); // R690：启动时清一次 30 天前的改动记录
  let ws = null;
  let stopped = false;
  let beat = null;
  let retry = null;
  const lag = loopLagMonitor(); // R952：只观测，不改心跳与重连行为
  let connectedAt = 0; // R952：本次连上的时刻
  let lastRecvAt = 0; // R952：最后一次收到服务器消息（含 pong）的时刻；只记账，不做保活判定
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const finish = (why) => { if (!stopped) { stopped = true; } resolveDone(why); };
  const send = (sock, msg) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(msg)); };
  // ---- R957：断线保活与补发 ----
  const resumable = new Map(); // 调用 id → 已攒输出字节数（只记可续传的普通工具调用）
  const outbox = []; // 断线期间攒下的 { id, msg }，重连后按顺序补发
  let resumeTimer = null;
  const dropResume = () => { clearTimeout(resumeTimer); resumeTimer = null; outbox.length = 0; resumable.clear(); };
  /** 统一出口：能发就发；发不出去且是可续传调用的输出/结果，就攒起来等重连。 */
  const deliver = (msg) => {
    if (ws && ws.readyState === WebSocket.OPEN) { send(ws, msg); if (msg.type === "result") resumable.delete(msg.id); return; }
    if (!resumeTimer || (msg.type !== "output" && msg.type !== "result") || !resumable.has(msg.id)) return;
    if (msg.type === "output") {
      const size = String(msg.data ?? "").length;
      let used = resumable.get(msg.id) ?? 0;
      while (used + size > RESUME_BUFFER_BYTES) { // 丢最旧的输出，给新输出和结果腾位置
        const i = outbox.findIndex((x) => x.id === msg.id && x.msg.type === "output");
        if (i < 0) break;
        used -= String(outbox[i].msg.data ?? "").length;
        outbox.splice(i, 1);
      }
      if (used + size > RESUME_BUFFER_BYTES) return;
      resumable.set(msg.id, used + size);
    }
    outbox.push({ id: msg.id, msg });
  };
  const browserInfo = () => {
    try {
      // @意图-6srgnw(2026-12-17): 云电脑环境按浏览器宿主的 socket 在不在报（老镜像没有＝未安装）
      const c = cloudBrowserStatus();
      if (c) return { installed: c.installed, version: c.version };
      const b = browserStatus();
      return { installed: b.installed, version: b.version };
    } catch { return { installed: false, version: null }; }
  };

  // @意图#R839(2026-11-15): R750 的入口曾调用不存在的 runSelfUpdate，网页一点就 ReferenceError；这里真正接上 handleSelfUpdate。
  // 同时只跑一个；重复指令马上回原因，失败保留旧版，成功才停旧进程让新版接管。
  let updating = false;
  async function runSelfUpdate(sock) {
    if (updating || stopped) {
      send(sock, { type: "self_update_result", ok: false, error: stopped ? "运行器正在停止" : "正在升级，请稍候" });
      return;
    }
    updating = true;
    try {
      // @意图-zze7p2(2026-12-23): 多平台子运行器的升级交给总管统一做（不自装自拉）；总管会停掉全部子进程换新版本。
      if (process.env.AGENT_RUNNER_SUPERVISED === "1" && typeof process.send === "function") {
        const r = await requestSupervisorUpdate();
        const ok = r?.ok === true;
        send(sock, { type: "self_update_result", ok, ...(ok ? { version: r.version } : { error: r?.error ?? "升级失败" }) });
        if (ok) log(`已交给总管升级到 ${r.version}，总管会重启各平台子进程`);
        return;
      }
      const quit = await handleSelfUpdate({ file, platform, selfUpdate: selfUpdateFn ?? selfUpdate, log }, (m) => send(sock, m));
      if (quit) stop();
    } catch (e) {
      const error = e?.message ?? String(e);
      log(`升级没成：${error}`);
      send(sock, { type: "self_update_result", ok: false, error: `升级失败：${error}` });
    } finally {
      updating = false;
    }
  }
  function connect() {
    if (stopped) return;
    const sock = new WebSocket(wsUrlOf(cfg.server));
    ws = sock;
    sock.addEventListener("open", () => {
      connectedAt = Date.now(); lastRecvAt = connectedAt; // R952
      // @意图-et8xeu(2026-12-14): 先把本机 mcp.json 读一遍并盯上，hello 里就能带上 MCP 服务端名字与能力位。
      void session.startMcpWatch((m) => send(sock, m)).catch(() => undefined).then(() => {
        if (ws !== sock) return;
        send(sock, { type: "hello", version: PROTOCOL_VERSION, device_id: cfg.device_id, token: cfg.token, bot_dirs: session.botDirs, library_dir: libraryDir(),
          name: cfg.name ?? os.hostname(), os: `${process.platform} ${os.release()}`, runner_version: RUNNER_VERSION, autostart: background, autostart_version: autostartVersion, browser: browserInfo(), search: searchConfigStatus(cfg.search), official: session.officialStatus(), resume: true,
          caps: [MCP_CAP, MCP_REMOVE_CAP, DIR_ROOT_CAP], mcp_servers: session.mcpServerNames() }); // R912：official 只报登录了哪几家；R957：resume 告知服务器本运行器支持断线续传；@意图-zmke5s 自启副本版本；@意图-et8xeu：caps 能力位与 MCP 服务端名字
      });
      beat = setInterval(() => send(sock, { type: "ping", browser: browserInfo(), mcp_servers: session.mcpServerNames() }), HEARTBEAT_MS); // @意图-et8xeu：心跳也报一次名字
    });
    sock.addEventListener("message", (ev) => {
      lastRecvAt = Date.now(); // R952：任何服务器消息都算收到（pong 也走这里）
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
      if (msg.type === "ready") {
        fails = 0;
        // @意图#R957(2026-11-24): 连回来了——取消「宽限到点就杀」，把攒下的输出/结果按顺序补发。
        clearTimeout(resumeTimer); resumeTimer = null;
        if (outbox.length) {
          const n = outbox.length;
          for (const { msg: m } of outbox.splice(0)) { send(sock, m); if (m.type === "result") resumable.delete(m.id); }
          log(`断线期间的 ${n} 条输出/结果已补发。`);
        }
        // 注意：不能整个 clear——还在跑的调用要留着 id，下次再断才能继续保活。
        const n = Object.keys(session.botDirs).length;
        const tail = background ? "（开机自启，在后台运行）" : "按 Ctrl-C 断开。";
        log(n ? `已连上服务器 ${cfg.server}，${n} 个 bot 选了目录。${tail}`
          : `已连上服务器 ${cfg.server}，还没有 bot 选目录：请在网页上每个 bot 的私聊里点输入框下面「我的电脑」那一行，再点「选择目录」。${tail}`);
      } else if (msg.type === "revoked") { session.killAll(); session.closeTerminals(); dropResume(); log("网页上已断开这台电脑，令牌已作废。要再连，请在网页上重新拿配对码配对。"); }
      else if (msg.type === "self_update") { void runSelfUpdate(sock); }
      else {
        // R957：记下可续传的普通工具调用，断线时只攒它们的输出/结果
        if (msg.type === "call" && RESUMABLE_OPS.has(msg.op) && typeof msg.id === "string") resumable.set(msg.id, 0);
        void session.onMessage(msg, deliver);
      }
    });
    sock.addEventListener("close", (ev) => {
      clearInterval(beat);
      session.killMcp(); // @意图-et8xeu：MCP 长驻进程断线就杀（不保活），下次调用时 pi 会懒重连
      if (ws === sock) ws = null;
      // @意图#R957(2026-11-24): 不再一断就杀活。正常/异常链路断开先保活，给宽限期等重连；
      // 停止、令牌失效、吊销、被顶掉仍照旧立即杀（不给被吊销的设备留活口）。
      const terminal = stopped || ev.code === CLOSE_BAD_TOKEN || ev.code === CLOSE_REVOKED || ev.code === CLOSE_REPLACED;
      if (terminal) { session.killAll(); session.closeTerminals(); dropResume(); }
      else if (!resumeTimer && resumable.size) {
        resumeTimer = setTimeout(() => {
          log(`断线超过 ${resumeGraceMs / 1000} 秒没连回来，把还在跑的 ${resumable.size} 个调用停掉。`);
          session.killAll(); dropResume();
        }, resumeGraceMs);
        resumeTimer.unref?.();
      } else if (!resumable.size) { session.killAll(); } // 没活可保：照旧清理弹窗等
      if (stopped) return;
      if (ev.code === CLOSE_BAD_TOKEN) { log("服务器不认这个令牌（可能已经在网页上断开过）。请重新配对。"); finish("bad_token"); return; }
      if (ev.code === CLOSE_REVOKED) { log("这台电脑已在网页上断开。请重新配对。"); finish("revoked"); return; }
      if (ev.code === CLOSE_REPLACED) { log("同一份配置在别处又开了一个运行器，服务器把这个顶掉了：这个先退出（不再重连）。"); finish("replaced"); return; }
      fails += 1;
      // @意图#R952(2026-11-24): 把断开原因记清楚：close code / reason、本次连了多久、
      // 最后一次收到服务器消息距今多久、自己卡顿了多久。判定与重连间隔一行不改。
      const now = Date.now();
      const detail = `code=${ev.code} reason=${ev.reason || "-"} upMs=${connectedAt ? now - connectedAt : 0} sinceRecvMs=${lastRecvAt ? now - lastRecvAt : -1} lagMs=${lag.lagMs()} lagMaxMs=${lag.maxMs()}`;
      if (fails === 1 || fails % 30 === 0) log(`和服务器的连接断了（${detail}），${retryMs / 1000} 秒后重连${fails > 1 ? `（已经连不上 ${fails} 次，会一直重试）` : ""}`);
      setTimeout(connect, retryMs);
    });
    sock.addEventListener("error", () => { /* close 里处理 */ });
  }
  connect();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    session.killAll();
    session.closeTerminals();
    session.stopMcpWatch(); // @意图-et8xeu
    dropResume(); // R957
    void session.closeBrowsers(); // R729
    void session.closeCloudBrowser(); // @意图-6srgnw
    try { stopCloudWatch(); } catch { /* ignore */ }
    clearInterval(beat);
    clearTimeout(retry);
    lag.stop(); // R952
    try { ws?.close(1000, "runner stopped"); } catch { /* ignore */ }
    resolveDone("stopped");
  };
  return { stop, done };
}

/** R666：同一份配置只能跑一个：配置旁边的 <配置>.lock 记着进程号 */
export const lockPath = (file = configPath()) => `${file}.lock`;
export function readLock(file = configPath()) {
  try { const j = JSON.parse(readFileSync(lockPath(file), "utf8")); return Number.isInteger(j?.pid) ? j : null; } catch { return null; }
}
export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
/**
 * 拿锁：别的活着的进程拿着就返回 { ok: false, pid, launchd }；否则写上自己（600）返回 { ok: true, release }。
 * 进程死了留下的旧锁直接覆盖。
 */
/** R732：a 比 b 新（只比 x.y.z；带预发布后缀的算旧一点；b 不是版本号 = 很旧） */
export function newerVersion(a, b) {
  const re = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
  const pa = re.exec(String(a ?? "")); const pb = re.exec(String(b ?? ""));
  if (!pa) return false;
  if (!pb) return true;
  for (let i = 1; i <= 3; i++) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d > 0; }
  return !String(a).includes("-") && String(b).includes("-");
}
// @意图#R732(2026-11-04): 锁里记版本号；拿不到锁时告诉调用方对方是不是旧版本（older：锁里没版本号或比我旧），旧的由 runStart 顶掉
// @意图#R666(2026-10-29): 防互踢（king 定必须做）：开机自启的在后台跑着，再在终端里 start 就提示「已经在后台连着」退出，不再两个互相顶
export function takeLock(file = configPath(), { pid = process.pid, launchd = process.env.AGENT_RUNNER_LAUNCHD === "1", version = RUNNER_VERSION } = {}) {
  const cur = readLock(file);
  if (cur && cur.pid !== pid && pidAlive(cur.pid)) return { ok: false, pid: cur.pid, launchd: !!cur.launchd, version: cur.version ?? null, older: newerVersion(version, cur.version) };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(lockPath(file), `${JSON.stringify({ pid, launchd, version, started_at: new Date().toISOString() })}\n`, { mode: 0o600 });
  return { ok: true, release: () => { if (readLock(file)?.pid === pid) rmSync(lockPath(file), { force: true }); } };
}

// @意图#R725(2026-11-03): Windows 被断开时也关掉计划任务，不然下次登录又白起一次
/** 被网页断开 / 令牌失效后把这份配置的开机自启关掉（不然每次登录都白起一次）；不是 Mac / Windows、没开都不要紧 */
async function autostartOffQuietly(file, deps) {
  // @意图-zze7p2: 总管带起的子运行器被断开时不能去删总管/别的平台的自启；只总管自己管自启。
  if (process.env.AGENT_RUNNER_SUPERVISED === "1") return false;
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") return false;
  try {
    const r = platform === "win32"
      ? await autostartOffWindows({ configFile: file, schtasks: deps.schtasks })
      : await autostartOff({ configFile: file, launchctl: deps.launchctl });
    return r.wasOn;
  } catch { return false; }
}

// @意图#R732(2026-11-04): 拿锁时发现拿着锁的是旧版本（或没记版本的老运行器）就先让它退出再接管，客户升级后不用自己停旧进程；同版本或更新的照旧提示退出
// @意图#R666(2026-10-29): 先拿锁（后台已在跑就提示退出 0）；开机自启时启动前日志超 5MB 清空、配置坏了/没配对也退出 0（不让 launchd 反复拉起）；
// 结束一律退出码 0（Ctrl-C、被网页断开、令牌失效、被顶掉），被断开 / 令牌失效时顺手关掉自启
// @意图#R663(2026-10-29): 前台跑 start，Ctrl-C 断开（pair --start 和 start 共用）
async function runStart(prog = progName(), deps = {}) {
  const say = deps.log ?? ((s) => console.log(`[${stamp()}] ${s}`)); // 测试可注入，避免替换全局 console 影响 test runner 输出
  const file = configPath();
  const background = process.env.AGENT_RUNNER_LAUNCHD === "1";
  if (background && truncateLogIfBig(logFileFor(file))) say("日志超过 5MB，已清空");
  let cfg;
  try { cfg = loadConfig(file); } catch (e) {
    if (background) { console.error(explainError(e)); process.exit(0); }
    throw e;
  }
  let lock = takeLock(file);
  if (!lock.ok && lock.older) {
    // R732：后台是旧版本（升级前起的那个还在内存里）：让它退出，我来接
    const old = lock;
    await stopPid(old.pid);
    lock = takeLock(file);
    if (lock.ok) say(`已顶掉旧版本 ${old.version ?? "（0.2.1 以前）"}（进程 ${old.pid}），现在是 ${RUNNER_VERSION}`);
  }
  if (!lock.ok) {
    console.log(`已经在后台连着，不用再开（进程 ${lock.pid}${lock.launchd ? "，开机自启起的" : ""}）。要停掉它：${prog} stop`);
    process.exit(0);
  }
  // @意图#R977(2026-11-25): 拿着锁的这个进程就是「当前版本」。升级时旧版先把新副本摆好、不换指针，
  //   新版拿到锁后在这里把 current 指向自己；旧版来不及换（或被结束）也不会留下一个指向废副本的指针。
  //   只在「自己就在 <home>/bin/<版本>/ 里跑」时校正，npx 缓存、源码目录里跑的不碰（详见 pointCurrentAtSelf）。
  pointCurrentAtSelf({ env: process.env });
  // @意图-zmke5s(2026-11-30): 前台 start 的新版发现自启还指着旧版时，自动把自启切到当前版本并把连接交给后台；
  //   不能只提示 autostart on，否则用户关终端就断、重启又回旧版。KeepAlive 语义不变。
  let autostartVersion = background ? RUNNER_VERSION : null;
  if (!background) {
    try {
      const platform = deps.platform ?? process.platform;
      const readStatus = deps.autostartStatus ?? (platform === "win32" ? autostartStatusWindows : autostartStatus);
      const st = await readStatus({ configFile: file, env: process.env, launchctl: deps.launchctl, schtasks: deps.schtasks, platform });
      autostartVersion = st?.version ?? null;
      if (st?.installed && st.version !== RUNNER_VERSION && (st.version == null || newerVersion(RUNNER_VERSION, st.version))) {
        say(`开机自启还指着旧版本 ${st.version ?? "（版本未知）"}，先把自启更新到 ${RUNNER_VERSION}…`);
        // 先放锁：autostart on 会 bootout/bootstrap，新后台进程要拿锁；当前进程等它接上后再退出。
        lock.release();
        try {
          await turnAutostartOn(file, prog, deps);
          return;
        } catch (e) {
          console.error(`开机自启自动更新失败：${e instanceof Error ? e.message : String(e)}`);
          const again = takeLock(file);
          if (!again.ok) { console.log(`后台已经接管（进程 ${again.pid}），这个窗口可以关了。`); return; }
          lock = again;
        }
      } else if (st?.installed && st.version && newerVersion(st.version, RUNNER_VERSION)) {
        say(`开机自启已经指向更新的版本 ${st.version}，这次不降级，继续前台跑。`);
      }
    } catch (e) {
      console.error(`读取开机自启状态失败（不影响这次启动）：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const start = deps.startRunner ?? startRunner; // 测试可注入，用来断言自动切后没有回退到前台连接
  const r = start(cfg, { file, background, autostartVersion });
  const quit = () => { r.stop(); lock.release(); setTimeout(() => process.exit(0), 100); };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  const why = await r.done;
  lock.release();
  if (why === "bad_token" || why === "revoked") {
    if (await autostartOffQuietly(file, deps)) say("已关掉开机自启（这台电脑在网页上断开了）。");
  }
  process.exit(0);
}

// @意图#R725(2026-11-03): Windows 也支持开机自启（计划任务，见 autostart.mjs）。Mac 和 Windows 都问；别的系统不开。
/** R666：配完要不要开机自启：flag（--autostart / --no-autostart）优先；不是 Mac / Windows 不开；是终端就问；不是终端（脚本、管道）不问、只提示 */
export function decideAutostart({ flag, platform = process.platform, tty = !!(process.stdin.isTTY && process.stdout.isTTY) }) {
  const supported = platform === "darwin" || platform === "win32";
  if (flag === true) return supported ? "on" : "unsupported";
  if (flag === false) return "off";
  if (!supported) return "off";
  return tty ? "ask" : "hint";
}

/** 终端里问一句 是/否；直接回车 = dflt */
export async function askYesNo(question, dflt = true, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, output });
  try {
    const a = (await rl.question(question)).trim().toLowerCase();
    if (!a) return dflt;
    return ["y", "yes", "是", "好", "要"].includes(a);
  } finally { rl.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 停掉拿着锁的那个运行器（不是自己）；等它真退出（最多 5 秒）。返回被停的锁信息，没有在跑的返回 null */
async function stopHolder(file) {
  const l = readLock(file);
  if (!l || l.pid === process.pid || !pidAlive(l.pid)) return null;
  await stopPid(l.pid);
  return l;
}
/** R732：发 SIGTERM 让它正常退出（退出码 0，launchd 不会再拉起），等最多 5 秒 */
async function stopPid(pid) {
  try { process.kill(pid, "SIGTERM"); } catch { /* 已经没了 */ }
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
}
/** R732：等新起的后台运行器拿到锁（锁里是 version 且进程活着），最多 ms 毫秒；拿到返回锁信息，超时 null */
export async function waitNewHolder(file, { version = RUNNER_VERSION, ms = 10000, step = 200 } = {}) {
  for (let t = 0; ; t += step) {
    const l = readLock(file);
    if (l && l.pid !== process.pid && l.version === version && pidAlive(l.pid)) return l;
    if (t >= ms) return null;
    await sleep(step);
  }
}

/**
 * R750：自己升级。版本号自己去 npm 查，不接收调用方给的版本或命令。
 * 下载的包按 integrity 校验 sha512，对不上就不替换。
 * fetchLatest / download / extract / spawnNext 都可以换成假的（测试用），默认走真的 npm。
 * 返回 { ok:true, version } 或 { ok:false, error }。成功时新进程已经拉起，调用方负责退出自己。
 */
// @意图#R750(2026-11-07): 网页点「升级」，运行器自己拉最新版换上，用户不用开终端。指令不带参数，目标版本自己查，
//   校验不过就不动旧版。没开开机自启的也拉一个后台新进程接上，不用先 Ctrl-C。
export const NPM_PACK_URL = (version) => `https://registry.npmjs.org/agent-hub-runner/-/agent-hub-runner-${version}.tgz`;
export async function fetchLatestPack(fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  const r = await fetchImpl("https://registry.npmjs.org/agent-hub-runner/latest", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) return null;
  const b = await r.json().catch(() => null);
  const version = typeof b?.version === "string" ? b.version : "";
  const integrity = typeof b?.dist?.integrity === "string" ? b.dist.integrity : "";
  if (!/^\d+\.\d+\.\d+/.test(version) || !integrity.startsWith("sha512-")) return null;
  return { version, integrity, tarball: typeof b?.dist?.tarball === "string" ? b.dist.tarball : NPM_PACK_URL(version) };
}
/** 下载 tgz。地址只接受 registry.npmjs.org，别的一律拒绝，不跟随调用方给的地址。 */
export async function downloadPack(latest, fetchImpl = globalThis.fetch, timeoutMs = 20000) {
  const url = new URL(latest.tarball);
  if (url.protocol !== "https:" || url.hostname !== "registry.npmjs.org") throw new Error("只从 registry.npmjs.org 下载");
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`下载失败 ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
/** 解压 tgz 到临时目录，返回 package/ 子目录（npm 包的根）。不执行包里的任何东西；拷什么由 installCopy 按来源包的 files 决定。 */
export async function extractPack(buf) {
  const { mkdtempSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-runner-upd-"));
  const tar = spawn("tar", ["-xzf", "-", "-C", dir], { stdio: ["pipe", "ignore", "ignore"] });
  const done = new Promise((resolve, reject) => { tar.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`解压失败 ${code}`))); tar.on("error", reject); });
  tar.stdin.end(buf);
  await done;
  // @意图#R977(2026-11-25): 不再用旧版 COPY_FILES 筛新包——那会把新版本新增的模块删掉，装出一个起不来的新副本。
  return path.join(dir, "package");
}
/**
 * 拉起新版后台进程。新版从刚装好的副本起，不从下载的临时目录起。
 * 开机自启的交给 launchd / 计划任务重新加载（新版按 R732 顶掉旧的）；没开的自己起一个后台进程，等它拿到锁。
 */
export async function spawnUpdated({ version, file, env = process.env, platform = process.platform, spawnFn = spawn, wait = waitNewHolder }) {
  const script = path.join(runnerHome(env), "bin", version, "runner.mjs");
  // R839：自启换装必须像用户手动 npx autostart on 一样由另一个进程做。旧 runner 若亲自 bootout / 停计划任务，
  // 会先把执行升级的自己杀掉；独立的新版本副本不受旧进程退出影响。前台升级仍只 start 新版。
  const autostart = (platform === "darwin" || platform === "win32") && env.AGENT_RUNNER_LAUNCHD === "1";
  const child = spawnFn(process.execPath, [script, ...(autostart ? ["autostart", "on"] : ["start"])], {
    detached: true,
    stdio: "ignore",
    env: { ...env, AGENT_RUNNER_CONFIG: file, AGENT_RUNNER_LAUNCHD: "" },
  });
  child.unref();
  const got = await wait(file, { version });
  if (!got) throw new Error("新版没有接上");
  return got;
}
/**
 * R750：处理一条 self_update。不看消息内容（版本号、命令都忽略），只跑 selfUpdate。
 * 回一条 self_update_result。成功返回 true，调用方退出让新版接上；失败返回 false，旧版继续跑。
 */
export async function handleSelfUpdate({ file, platform, selfUpdate: run = selfUpdate, log = () => {} }, send) {
  const r = await run({ file, env: process.env, platform }).catch((e) => ({ ok: false, error: e?.message ?? String(e) }));
  send({ type: "self_update_result", ok: r.ok === true, ...(r.ok ? { version: r.version } : { error: r.error ?? "升级失败" }) });
  if (r.ok) { log(`已换到 ${r.version}，这个进程退出，新版接上`); return true; }
  log(`升级没成：${r.error}`);
  return false;
}
export async function selfUpdate({ file = configPath(), env = process.env, platform = process.platform, fetchLatest = () => fetchLatestPack(), download = downloadPack, extract = extractPack, spawnNext = spawnUpdated, currentVersion = RUNNER_VERSION } = {}) {
  const latest = await fetchLatest().catch(() => null);
  if (!latest) return { ok: false, error: "查不到最新版，没有更换" };
  if (!newerVersion(latest.version, currentVersion)) return { ok: false, error: `已经是最新版（${currentVersion}）` };
  const buf = await download(latest).catch(() => null);
  if (!buf) return { ok: false, error: "下载失败，没有更换" };
  if (!integrityOk(buf, latest.integrity)) return { ok: false, error: "下载的包校验对不上，没有更换" };
  let srcDir;
  try { srcDir = await extract(buf, latest.version); } catch (e) { return { ok: false, error: `解压失败，没有更换：${e?.message ?? e}` }; }
  // @意图#R977(2026-11-25): 先把文件摆好，**不**换 current 指针（新版自己拿到锁后会把指针指向自己，见 runStart）。
  //   以前先换指针再拉进程，拉不起来时 launchd 一直去跑那个没验证过的新副本，一重启/重登就彻底连不上。
  try { installCopy({ srcDir, version: latest.version, env, platform, switchCurrent: false }); }
  catch (e) { return { ok: false, error: `装不上新版本，没有更换：${e?.message ?? e}` }; }
  try {
    await spawnNext({ version: latest.version, file, env });
  } catch (e) { return { ok: false, error: `新版没接上，没有换掉正在跑的：${e?.message ?? e}` }; }
  // @意图#R977(2026-11-25): 指针不在这里换——新版自己会换（自启路 autostartOn→installCopy、前台路 runStart→
  //   pointCurrentAtSelf）。旧版只负责「摆文件 + 拉起新版 + 等它拿锁」，写 current 只有一处，不两份各写一次。
  return { ok: true, version: latest.version };
}

const here = () => path.dirname(fileURLToPath(import.meta.url));
// @意图#R977(2026-11-25): 升级时旧版不换指针，新版拿到锁后再把 current 指向自己。
/**
 * 把 current 指针校正到自己。只有「我就在 <home>/bin/<版本>/ 里跑」时才动；
 * npx 缓存、源码目录里跑的不碰（那不是被 launchd 拉起的那份）。
 * 返回是否真的改了指针；改不了不抛错。
 */
export function pointCurrentAtSelf({ version = RUNNER_VERSION, env = process.env, hereDir = here(), platform = process.platform } = {}) {
  const binRoot = path.join(runnerHome(env), "bin");
  const destDir = path.join(binRoot, version);
  if (real(hereDir) !== real(destDir)) return false;
  const cur = path.join(binRoot, "current");
  const points = (() => { try { return real(cur); } catch { return null; } })();
  if (points === real(destDir)) return false; // 已经指着自己，不用动
  try { switchCurrent({ version, env, platform }); return true; } catch { return false; }
}
// @意图#R666(2026-10-29): 开启自启：前台有一个在跑就先停掉它（不然后台那个起来就因为锁退出了），再交给 autostart.mjs（复制自己、写 plist、加载）
// @意图#R725(2026-11-03): Windows 走计划任务（autostartOnWindows），Mac 走 launchd。提示里的「这台 Mac」按平台写。
// @意图#R732(2026-11-04): 不管拿着锁的是终端里的还是开机自启起的（包括别的标签起的旧版本），一律先停掉；装好后等新版本真的拿到锁才报「已设开机自启」，没接上就说清楚、给日志位置
async function turnAutostartOn(file, prog, deps = {}) {
  const say = deps.log ?? ((s) => console.log(`[${stamp()}] ${s}`)); // 测试可注入，避免替换全局 console 影响 test runner 输出
  await stopHolder(file);
  const platform = deps.platform ?? process.platform;
  const r = platform === "win32"
    ? await autostartOnWindows({ configFile: file, version: RUNNER_VERSION, srcDir: here(), execPath: deps.execPath, schtasks: deps.schtasks })
    : await autostartOn({ configFile: file, version: RUNNER_VERSION, srcDir: here(), launchctl: deps.launchctl, platform });
  const where = platform === "win32" ? "这台电脑" : "这台 Mac";
  const got = await (deps.waitNewHolder ?? waitNewHolder)(file, { version: RUNNER_VERSION });
  if (!got) {
    say(`开机自启已经装好（${RUNNER_VERSION}），但等了 10 秒后台还没连上。可以看日志找原因：${r.log}\n过一会儿可以再运行一次：${prog} autostart on`);
    return r;
  }
  say(`已设开机自启：以后登录${where}会自动连上，不用开终端。现在已经在后台连着，可以关掉这个终端窗口了。\n日志：${r.log}\n关掉开机自启：${prog} autostart off`);
  return r;
}

const usage = (prog) => `用法：
  ${prog} pair <配对码>@<服务器地址> [--no-start] [--autostart | --no-autostart]
    （网页上「我的电脑」里复制的就是这一条；配完直接连上，Mac 上会问要不要开机自动连上；--no-start 只配对不连）
    （老写法 ${prog} pair <配对码> --server <地址> 也能用）
  ${prog} pair <配对码>@<服务器地址> [--no-start] [--replace]
    多平台：平台标识由服务器在配对时自动给（platforms/<标识>/），不用自己填；不同平台可各连不同服务器
  ${prog} start [--platform <平台标识>]   平台档案存在时起总管（带起所有平台子进程）；不存在的旧单配置仍照旧连服务器
  ${prog} stop [--platform <平台标识>]    停总管及全部平台子进程（带 --platform 只停用那一个平台）
  ${prog} status [--platform <平台标识>]  看配置、各 bot 的目录、在不在跑、开机自启（多平台看总管和各平台）
  ${prog} platforms          列出所有平台档案（服务器、运行状态）
  ${prog} set-dir [--platform <平台标识>] <bot_id> <路径>   直接指定这个 bot 的授权目录（和网页上点「选择目录」走同一套检查；弹窗弹不出来时用）
  ${prog} autostart on|off|status   开机自启（Mac 用 launchd，Windows 用计划任务；多平台只装一个总管自启）
  ${prog} uninstall [--purge]       关掉自启、删掉本地副本和日志（--purge 连配置一起删）
  ${prog} browser [--platform <平台标识>] install    装 bot 专用的浏览器（playwright-core + 一只独立的 Chromium，约 200MB，先官方源、失败换国内镜像）
  ${prog} browser [--platform <平台标识>] status     看浏览器装没装（浏览器程序本体多平台共用一份）
  ${prog} --version
目录请连上后在网页上每个 bot 的私聊里点输入框下面「我的电脑」那一行选，Mac / Windows 上会弹窗让你选。`;

// @意图-zze7p2(2026-12-23): 多平台模式的公共动作（只在没有 --platform 改变 process.env 时用 rootEnv）。
function printPlatformsStatus(rootEnv = process.env) {
  const rep = platformStatuses(rootEnv);
  const sup = rep.supervisor;
  console.log(`总管：${sup.running ? `在跑（进程 ${sup.pid}${sup.version ? `，版本 ${sup.version}` : ""}）` : "没在跑"}`);
  if (!rep.platforms.length) {
    console.log("还没有平台档案。配对：agent-hub-runner pair <配对码>@<地址>（平台标识由服务器给）");
    return rep;
  }
  for (const p of rep.platforms) {
    const cfgPart = p.configured
      ? `服务器 ${p.server ?? "?"}${p.name ? `，电脑名 ${p.name}` : ""}${p.deviceId ? `，设备 ${p.deviceId}` : ""}`
      : "还没配对";
    const runPart = p.stopped ? "已手动停用（start --platform 恢复）"
      : p.running ? `在跑（进程 ${p.pid}${p.lockVersion ? `，版本 ${p.lockVersion}` : ""}）`
        : p.exitReason ? `已退出：${p.exitReason.message ?? "子进程正常退出，需重新配对或 start --platform 恢复"}`
          : "没在跑";
    console.log(`- ${p.id}：${cfgPart}；${runPart}`);
  }
  return rep;
}

function printPlatformStatus(id, ctx) {
  const file = configPath();
  let cfg = null;
  try { cfg = loadConfig(file); } catch { /* 没配对 */ }
  const stopped = existsSync(platformStoppedMarker(id, ctx.rootEnv));
  const exitReason = readPlatformExitReason(id, ctx.rootEnv);
  const l = readLock(file);
  const running = !!(l && pidAlive(l.pid));
  const nowText = stopped ? "已手动停用（start --platform 恢复）" : running ? `在跑（进程 ${l.pid}${l.launchd ? "，总管带起" : ""}）` : exitReason ? `已退出：${exitReason.message ?? "子进程正常退出，需重新配对或 start --platform 恢复"}` : "没在跑";
  if (!cfg) {
    console.log(`平台 ${id}：还没配对（${file}）。配对：${progName()} pair <配对码>@<服务器地址>`);
    return;
  }
  console.log(`平台：${id}\n服务器：${cfg.server}\n设备：${cfg.device_id}\n运行器版本：${RUNNER_VERSION}\n现在：${nowText}\n配置文件：${file}`);
}

async function turnSupervisorAutostartOn(prog, deps = {}, env = process.env) {
  const say = deps.log ?? ((s) => console.log(`[${stamp()}] ${s}`));
  await stopSupervisorAndChildren(env);
  const platform = deps.platform ?? process.platform;
  const r = platform === "win32"
    ? await autostartOnSupervisorWindows({ version: RUNNER_VERSION, srcDir: here(), execPath: deps.execPath, schtasks: deps.schtasks, env })
    : await autostartOnSupervisor({ version: RUNNER_VERSION, srcDir: here(), execPath: deps.execPath, launchctl: deps.launchctl, platform, env });
  const got = await (deps.waitSupervisor ?? waitSupervisorHolder)({ env, version: RUNNER_VERSION });
  if (!got) {
    say(`总管开机自启已经装好（${RUNNER_VERSION}），但等了 10 秒总管还没起来。看日志：${r.log}\n过一会儿可以再运行一次：${prog} autostart on`);
    return r;
  }
  const where = platform === "win32" ? "这台电脑" : "这台 Mac";
  say(`已设总管开机自启：以后登录${where}会自动拉起总管，各平台子进程由总管带起，不用开终端。\n日志：${r.log}\n关掉开机自启：${prog} autostart off`);
  return r;
}

async function runSupervisorForeground(prog, deps = {}, env = process.env) {
  const say = deps.log ?? ((s) => console.log(`[${stamp()}] ${s}`));
  const sup = (deps.runSupervisor ?? runSupervisor)({
    env, version: RUNNER_VERSION, runnerScript: deps.runnerScript ?? fileURLToPath(import.meta.url),
    platform: deps.platform ?? process.platform, spawnFn: deps.spawn, scanMs: deps.scanMs, restartBaseMs: deps.restartBaseMs, restartMaxMs: deps.restartMaxMs,
    selfUpdate: deps.selfUpdate ?? selfUpdate, switchCurrent: deps.switchCurrent ?? switchCurrent, log: say,
  });
  if (sup.alreadyRunning) { console.log(`总管已经在后台跑着。要停：${prog} stop`); return sup; }
  const quit = () => { void sup.stop(); };
  process.once("SIGINT", quit);
  process.once("SIGTERM", quit);
  try {
    const why = await sup.done;
    say(why === "stopped" ? "总管已停（各平台子进程也停了）。" : why === "self-updated" ? "总管已升级，交给新总管继续。" : "总管结束。");
  } finally {
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
  }
  return sup;
}

// @意图#R729(2026-11-04): 新命令 browser install | status（装 bot 专用浏览器、看装没装）
// @意图#R666(2026-10-29): pair 默认配完直接 start（--no-start 只配对）；配完按 decideAutostart 问 / 提示 / 开启开机自启，开了就不在前台跑；
// 新命令 stop、autostart on|off|status、uninstall、--version；status 多显示在不在跑、版本、开机自启；用法里的命令按运行方式写（npx 时写 npx 写法）
// @意图#R664(2026-10-29): 导出给 bin/agent-hub-runner.mjs 调；用法和「现在运行：… start」里的命令名用 progName（装好的 agent-hub-runner，仓库里 node 写法）
// @意图#R663(2026-10-29): pair --start 配对成功后直接进 start（二甲）；提示里「我的电脑」改成在私聊输入框下面那一行点开（R663 挪了位置）；不带 --start 照旧提示再运行 start（R666 起默认就 start，--no-start 才提示）
// @意图#R640(2026-10-27): pair 带 --dir 只提示不报错；status 列出每个 bot 的目录；用法文字去掉 --dir
// @意图-zze7p2(2026-12-23): 主入口：带 --platform 时临时切到该平台档案的 home/config（并在 finally 还原）；不带时走旧单平台或总管模式。
export async function main(argv, prog = progName(), deps = {}) {
  checkNode();
  const a = parseArgs(argv);
  if (a.cmd === "pair" && a.platform !== undefined) throw new Error("pair 不再接受 --platform：平台标识由服务器在配对时自动确定，请直接运行网页上给的配对命令（不带 --platform）。");
  const rootEnv = { ...process.env };
  const platformId = a.platform !== undefined ? validatePlatformId(a.platform) : null;
  if (platformId) {
    const keys = ["AGENT_RUNNER_HOME", "AGENT_RUNNER_CONFIG", "AGENT_RUNNER_SHARED_HOME", "AGENT_RUNNER_PLATFORM"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const pe = platformEnvFor(platformId, rootEnv);
    process.env.AGENT_RUNNER_HOME = pe.AGENT_RUNNER_HOME;
    process.env.AGENT_RUNNER_CONFIG = pe.AGENT_RUNNER_CONFIG;
    process.env.AGENT_RUNNER_SHARED_HOME = pe.AGENT_RUNNER_SHARED_HOME;
    process.env.AGENT_RUNNER_PLATFORM = pe.AGENT_RUNNER_PLATFORM;
    try { return await runCli(a, prog, deps, { platformId, rootEnv }); }
    finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  }
  const platformMode = hasConfiguredPlatforms(rootEnv) || supervisorStatus(rootEnv).running;
  return runCli(a, prog, deps, { platformId: null, rootEnv, platformMode });
}

async function runCli(a, prog, deps = {}, ctx = {}) {
  const platform = deps.platform ?? process.platform;
  const platformId = ctx.platformId ?? null;
  const rootEnv = ctx.rootEnv ?? process.env;
  const platformMode = ctx.platformMode === true;
  if (a.cmd === "pair") {
    const r = await pair({ code: a.positional[0], dir: a.dir, server: a.server, name: a.name ?? os.hostname(), replace: a.replace === true, blockOldServer: platformMode, rootEnv });
    if (r.dirIgnored) console.log(PAIR_DIR_IGNORED);
    const where = "目录：连上后在网页上每个 bot 的私聊里，点输入框下面「我的电脑」那一行选。";
    const pairedPlatform = r.platform ?? null;
    if (pairedPlatform) { unmarkPlatformStopped(pairedPlatform, rootEnv); clearPlatformExitReason(pairedPlatform, rootEnv); }
    console.log(`配对成功（${pairedPlatform ? `平台 ${pairedPlatform}，` : ""}服务器 ${r.server}）。${where}\n配置存在 ${r.file}（权限 600）。`);
    if (r.oldServer) console.log(OLD_SERVER_PLATFORM_HINT);
    const how = decideAutostart({ flag: a.autostart, platform, tty: deps.tty });
    let on = how === "on";
    if (how === "ask") on = await (deps.ask ?? askYesNo)(pairedPlatform ? "开机自动拉起总管（所有平台一起）？以后不用开终端 (Y/n) " : "开机自动连上？以后不用开终端 (Y/n) ", true);
    if (how === "unsupported") console.log(ONLY_MAC + "，这次不设。");
    if (on) {
      try {
        if (pairedPlatform) await turnSupervisorAutostartOn(prog, deps, rootEnv);
        else await turnAutostartOn(r.file, prog, deps);
        return;
      } catch (e) { console.log(`开机自启没设成：${explainError(e)}\n这次先在前台连着（终端窗口别关）。`); }
    }
    if (how === "ask") console.log(`好的，不设开机自启。以后想开：${prog} autostart on`);
    if (how === "hint") console.log(`想开机自动连上（不用开终端）：运行 ${prog} autostart on`);
    if (a.start === false) { console.log(pairedPlatform ? `现在启动总管：${prog} start` : `现在运行：${prog} start`); return; }
    if (pairedPlatform) {
      console.log("接着启动总管连接各平台……");
      await runSupervisorForeground(prog, deps, rootEnv);
      return;
    }
    console.log("接着连服务器……");
    await runStart(prog, deps);
    return;
  }
  if (a.cmd === "start") {
    if (platformId) {
      unmarkPlatformStopped(platformId, rootEnv);
      clearPlatformExitReason(platformId, rootEnv);
      const sup = supervisorStatus(rootEnv);
      if (sup.running) { console.log(`总管在跑（进程 ${sup.pid}），平台 ${platformId} 的停用/退出标记已清除，几秒内会重新拉起。`); return; }
      await runStart(prog, deps);
      return;
    }
    if (platformMode) { await runSupervisorForeground(prog, deps, rootEnv); return; }
    await runStart(prog, deps);
    return;
  }
  if (a.cmd === "supervisor") { await runSupervisorForeground(prog, deps, rootEnv); return; }
  if (a.cmd === "platforms") { printPlatformsStatus(rootEnv); return; }
  if (a.cmd === "stop") {
    if (platformId) {
      markPlatformStopped(platformId, rootEnv);
      const l = await stopPlatformProcess(platformId, rootEnv);
      console.log(l ? `已停用平台 ${platformId}（进程 ${l.pid}）。总管不会再拉起它；恢复：${prog} start --platform ${platformId}` : `平台 ${platformId} 没在跑（已标记停用，总管不会拉起；恢复：${prog} start --platform ${platformId}）`);
      return;
    }
    if (platformMode) {
      const stopped = await stopSupervisorAndChildren(rootEnv);
      console.log(stopped.length ? `已停掉总管/平台子进程（进程 ${stopped.join("、")}）。` : "没有在跑的总管。");
      return;
    }
    const l = await stopHolder(configPath());
    if (!l) { console.log("没有在跑的运行器。"); return; }
    console.log(`已停掉（进程 ${l.pid}）。${l.launchd ? `开机自启还开着，下次登录会自己连上；不想要：${prog} autostart off` : ""}`);
    return;
  }
  if (a.cmd === "autostart") {
    const sub = a.positional[0] ?? "status";
    if (platformId) throw new Error("autostart 不带 --platform：多平台共用一个总管开机自启；先配对平台再运行 autostart on");
    if (platformMode) {
      if (sub === "on") {
        if (!configuredPlatforms(rootEnv).length) throw new Error(`还没有平台配对。先运行：${prog} pair <配对码>@<服务器地址>`);
        await turnSupervisorAutostartOn(prog, deps, rootEnv);
        return;
      }
      if (platform !== "darwin" && platform !== "win32") { console.log(ONLY_MAC); return; }
      if (sub === "off") {
        const r = platform === "win32"
          ? await autostartOffSupervisorWindows({ env: rootEnv, schtasks: deps.schtasks })
          : await autostartOffSupervisor({ env: rootEnv, launchctl: deps.launchctl });
        await stopSupervisorAndChildren(rootEnv);
        console.log(r.wasOn ? "已关掉总管开机自启（总管和平台子进程也停了）。" : "本来就没开总管开机自启。");
        return;
      }
      if (sub === "status") {
        const st = platform === "win32"
          ? await autostartStatusSupervisorWindows({ env: rootEnv, schtasks: deps.schtasks })
          : await autostartStatusSupervisor({ env: rootEnv, launchctl: deps.launchctl, platform });
        const sup = supervisorStatus(rootEnv);
        const pid = st.pid || sup.pid;
        const where = st.task ? `计划任务：${st.task}` : `plist：${st.plist}`;
        console.log(st.installed ? `总管开机自启：开着（${st.loaded || sup.running ? (pid ? `后台在跑，进程 ${pid}` : "已加载，现在没在跑") : "还没加载"}）\n${where}\n日志：${st.log}` : "总管开机自启：没开");
        for (const p of st.problems) console.log(`注意：${p}`);
        return;
      }
      throw new Error(`autostart 后面只能是 on、off 或 status（${sub} 不认识）`);
    }
    const file = configPath();
    if (sub === "on") { loadConfig(file); await turnAutostartOn(file, prog, deps); return; }
    if (platform !== "darwin" && platform !== "win32") { console.log(ONLY_MAC); return; }
    // @意图#R725(2026-11-03): Windows 的 off / status 走计划任务，Mac 走 launchd
    if (sub === "off") {
      const r = platform === "win32"
        ? await autostartOffWindows({ configFile: file, schtasks: deps.schtasks })
        : await autostartOff({ configFile: file, launchctl: deps.launchctl });
      console.log(r.wasOn ? "已关掉开机自启（后台那个也停了）。" : "本来就没开开机自启。");
      return;
    }
    if (sub === "status") {
      const st = platform === "win32"
        ? await autostartStatusWindows({ configFile: file, schtasks: deps.schtasks })
        : await autostartStatus({ configFile: file, launchctl: deps.launchctl, platform });
      const where = st.task ? `计划任务：${st.task}` : `plist：${st.plist}`;
      console.log(st.installed ? `开机自启：开着（${st.loaded ? (st.pid ? `后台在跑，进程 ${st.pid}` : "已加载，现在没在跑") : "还没加载"}）\n${where}\n日志：${st.log}` : "开机自启：没开");
      for (const p of st.problems) console.log(`注意：${p}`);
      return;
    }
    throw new Error(`autostart 后面只能是 on、off 或 status（${sub} 不认识）`);
  }
  if (a.cmd === "uninstall") {
    if (platformMode) {
      await stopSupervisorAndChildren(rootEnv);
      if (platform === "darwin") await autostartOffSupervisor({ env: rootEnv, launchctl: deps.launchctl }).catch(() => {});
      if (platform === "win32") await autostartOffSupervisorWindows({ env: rootEnv, schtasks: deps.schtasks }).catch(() => {});
      const home = runnerHome(rootEnv);
      const launchDir = process.env.AGENT_RUNNER_LAUNCH_AGENTS || path.join(os.homedir(), "Library", "LaunchAgents");
      const legacyLeft = (() => { try { return readdirSync(launchDir).some((f) => f.startsWith("com.agenthub.runner") && f !== "com.agenthub.runner.supervisor.plist"); } catch { return false; } })();
      if (!legacyLeft) {
        rmSync(path.join(home, "bin"), { recursive: true, force: true });
        rmSync(path.join(home, "logs"), { recursive: true, force: true });
      }
      const ps = configuredPlatforms(rootEnv);
      let purge = !!a.purge;
      if (!purge && ps.length && (deps.tty ?? !!(process.stdin.isTTY && process.stdout.isTTY))) {
        purge = await (deps.ask ?? askYesNo)(`要连 ${ps.length} 个平台的配对信息（令牌）一起删掉吗？删了以后要重新配对 (y/N) `, false);
      }
      if (purge) {
        for (const p of ps) { rmSync(p.configFile, { force: true }); rmSync(platformLockFile(p.id, rootEnv), { force: true }); rmSync(platformStoppedMarker(p.id, rootEnv), { force: true }); }
      }
      console.log(`已卸载多平台总管：开机自启关了、总管/平台子进程停了。${purge ? `已删 ${ps.length} 个平台的配置（令牌）；记得在网页「我的电脑」里点「断开」。` : `平台配置留着；连配置一起删：${prog} uninstall --purge`}`);
      return;
    }
    const file = configPath();
    if (platform === "darwin") await autostartOff({ configFile: file, launchctl: deps.launchctl }).catch(() => {});
    await stopHolder(file);
    const home = runnerHome();
    if (!otherAutostarts(file).length) {
      rmSync(path.join(home, "bin"), { recursive: true, force: true });
      rmSync(path.join(home, "logs"), { recursive: true, force: true });
    }
    let purge = !!a.purge;
    if (!purge && existsSync(file) && (deps.tty ?? !!(process.stdin.isTTY && process.stdout.isTTY))) {
      purge = await (deps.ask ?? askYesNo)("要连配对信息（令牌）一起删掉吗？删了以后要重新配对 (y/N) ", false);
    }
    if (purge) { rmSync(file, { force: true }); rmSync(lockPath(file), { force: true }); }
    console.log(`已卸载：开机自启关了、本地副本和日志删了。${purge ? `配置也删了（${file}）；记得在网页「我的电脑」里点「断开」作废令牌。` : `配置留着（${file}）；连配置一起删：${prog} uninstall --purge`}`);
    return;
  }
  if (a.cmd === "set-dir") {
    // @意图#R716(2026-11-02): 不靠弹窗也能设目录（无桌面会话 / 弹不出来时应急），走和网页选目录同一套检查
    if (!platformId && platformMode) { console.log(`现在是多平台模式，请加 --platform <平台标识>：${prog} set-dir --platform <id> <bot_id> <路径>`); process.exitCode = 1; return; }
    const file = configPath();
    const bot = a.positional[0];
    const dir = a.positional[1];
    if (!bot || !dir) { console.log(`用法：${prog} set-dir${platformId ? ` --platform ${platformId}` : ""} <bot_id> <路径>\n  bot_id 在网页这个 bot 的私聊里、输入框下面「我的电脑」那一行能看到`); process.exitCode = 1; return; }
    let cfg;
    try { cfg = loadConfig(file); } catch (e) { console.log(e?.message ?? String(e)); process.exitCode = 1; return; }
    if (!cfg?.token) { console.log(`还没配对：${file} 里没有令牌。先在网页上配对：${prog} pair <配对码>@<服务器地址>（平台名服务器自动给，不用带 --platform）`); process.exitCode = 1; return; }
    let real;
    try { real = await checkDir(dir); } catch (e) { console.log(e?.message ?? String(e)); process.exitCode = 1; return; }
    cfg.bot_dirs = { ...botDirsOf(cfg), [bot]: real };
    delete cfg.dir; // 老格式的单一 dir 不再写回
    saveConfig(cfg, file);
    const l = readLock(file);
    const running = l && pidAlive(l.pid);
    console.log(`已设：${bot} → ${real}`);
    console.log(running ? (platformId ? `平台 ${platformId} 正在跑（进程 ${l.pid}），重启这个平台后生效：${prog} stop --platform ${platformId} && ${prog} start --platform ${platformId}` : `运行器正在跑（进程 ${l.pid}），重启后生效：${prog} stop && ${prog} start`) : `配置文件：${file}`);
    return;
  }
  if (a.cmd === "status") {
    if (platformId) { printPlatformStatus(platformId, { rootEnv }); return; }
    if (platformMode || listPlatforms(rootEnv).length) { printPlatformsStatus(rootEnv); return; }
    const file = configPath();
    const cfg = loadConfig(file);
    const d = Object.entries(botDirsOf(cfg));
    const l = readLock(file);
    const run = l && pidAlive(l.pid) ? `在跑（进程 ${l.pid}${l.launchd ? "，开机自启" : ""}）` : "没在跑";
    let auto = "";
    if (platform === "darwin") {
      const st = await autostartStatus({ configFile: file, launchctl: deps.launchctl, platform }).catch(() => null);
      auto = `\n开机自启：${st?.installed ? "开着" : "没开"}${st?.problems?.length ? `（${st.problems.join("；")}）` : ""}`;
    }
    console.log(`服务器：${cfg.server}\n设备：${cfg.device_id}\n运行器版本：${RUNNER_VERSION}\n现在：${run}${auto}\n各 bot 的授权目录：${d.length ? d.map(([b, p]) => `\n  ${b}：${p}`).join("") : "（还没有，连上后在每个 bot 的私聊里点「选择目录」）"}`);
    return;
  }
  // @意图#R729(2026-11-04): 乙：浏览器组件不进运行器的依赖，用户敲这一条才装（网页抽屉里给的就是它）；status 只看文件，不加载
  if (a.cmd === "browser") {
    const sub = a.positional[0] ?? "status";
    if (sub === "install") { await (deps.installBrowser ?? installBrowser)({ log: (t) => console.log(t) }); return; }
    if (sub === "status") {
      const st = browserStatus();
      console.log(st.installed ? `浏览器：装好了（playwright-core ${st.version}）`
        : st.reason === "version_mismatch" ? `浏览器：版本不对（装的是 ${st.version}），重新运行 ${prog} browser install`
          : `浏览器：还没装。运行 ${prog} browser install`);
      return;
    }
    throw new Error(`browser 后面只能是 install 或 status（${sub} 不认识）`);
  }
  if (a.cmd === "version") { console.log(RUNNER_VERSION); return; }
  console.log(usage(prog));
  process.exitCode = a.cmd && a.cmd !== "help" ? 1 : 0;
}

const real = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };

/** 这个文件是不是被直接运行的（经符号链接运行也算：两边都换成真实路径再比）。 */
// @意图#R664(2026-10-29): npm 装好的命令是指向源码的符号链接，原来按字面路径比较会判成「不是直接运行」、什么都不做；改成真实路径比较
export function isMainModule(argv1 = process.argv[1], metaUrl = import.meta.url) {
  return !!argv1 && real(argv1) === real(fileURLToPath(metaUrl));
}

/**
 * 用法和提示里怎么称呼自己：npm 装好的（经 bin 里的 agent-hub-runner 链接运行，或文件在 node_modules 里）说 agent-hub-runner，
 * 仓库里直接跑说 node <相对路径>。
 */
// @意图#R666(2026-10-29): npx 跑的（npm 设 npm_lifecycle_event=npx，或文件在 npx 缓存 _npx 目录里）和开机自启的本地副本（~/.agent-runner/bin 下）都写 npx 写法：
// 这两种情况电脑上都没有 agent-hub-runner 这个命令
// @意图#R664(2026-10-29): 用法和配对成功提示按运行方式区分：装好的显示 agent-hub-runner …，仓库里显示 node 写法
export function progName(entry = process.argv[1], cwd = process.cwd(), env = process.env) {
  if (!entry) return PKG_BIN;
  if (isNpx(entry, env)) return NPX_CMD;
  const r = real(entry);
  const bin = real(path.join(runnerHome(env), "bin"));
  if (r === bin || r.startsWith(`${bin}${path.sep}`)) return NPX_CMD;
  if (path.basename(entry) === PKG_BIN) return PKG_BIN;
  if (/[\\/]node_modules[\\/]/.test(r)) return PKG_BIN;
  return `node ${path.relative(cwd, r) || path.basename(r)}`;
}
/** 是不是 npx 跑起来的 */
export function isNpx(entry = process.argv[1], env = process.env) {
  if (env.npm_lifecycle_event === "npx") return true;
  return !!entry && /[\\/]_npx[\\/]/.test(real(entry));
}

// @意图#R666(2026-10-29): 出错时打大白话（权限不够单独说）
if (isMainModule()) {
  main(process.argv.slice(2)).catch((e) => { console.error(explainError(e)); process.exit(1); });
}
