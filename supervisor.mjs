// @意图-zze7p2(2026-12-23): 运行器多平台总管（一壳多进程，king 12-23 16:25 选 B）。
//   - 一个总管进程（一份安装、一个开机自启）扫 <runnerHome>/platforms/<id>/config.json，为每个平台各 spawn 一个独立的
//     单平台运行器子进程（AGENT_RUNNER_HOME=<平台目录>、AGENT_RUNNER_CONFIG=<平台目录>/config.json）。
//   - 子进程崩溃自动重启（退避），0 退出（被断开／令牌失效／被顶掉）不拉起；总管停时先停所有子进程。
//   - 自更新：子进程把 self_update 交给总管；总管统一更新一次，再停子进程、切新版本、拉起新总管（不会各装各的／双总管）。
//   - 旧的单平台用法（没有 platforms/*）完全不经过这里。
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LOG_MAX_BYTES, runnerHome, switchCurrent, truncateLogIfBig } from "./autostart.mjs";
import { clearPlatformExitReason, configuredPlatforms, listPlatforms, platformEnvFor, platformLockFile, platformStoppedMarker, readPlatformExitReason, validatePlatformId, writePlatformExitReason } from "./profiles.mjs";

export const SUPERVISOR_LOCK_FILE = "supervisor.lock";
export const SUPERVISOR_SCAN_MS = 2000;
export const SUPERVISOR_RESTART_BASE_MS = 1000;
export const SUPERVISOR_RESTART_MAX_MS = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

export const supervisorLockPath = (env = process.env) => path.join(runnerHome(env), SUPERVISOR_LOCK_FILE);
export const supervisorLogPath = (env = process.env) => path.join(runnerHome(env), "logs", "supervisor.log");
export const platformRunnerLogPath = (id, env = process.env) => path.join(platformEnvFor(id, env).AGENT_RUNNER_HOME, "logs", "runner.log");

export function readSupervisorLock(env = process.env) {
  try {
    const j = JSON.parse(readFileSync(supervisorLockPath(env), "utf8"));
    return j && Number.isInteger(j.pid) ? j : null;
  } catch { return null; }
}

/** 拿总管单实例锁：有活着的总管就返回 { ok:false, pid }。 */
export function takeSupervisorLock(env = process.env, { pid = process.pid, version = null } = {}) {
  const cur = readSupervisorLock(env);
  if (cur && cur.pid !== pid && pidAlive(cur.pid)) return { ok: false, pid: cur.pid, version: cur.version ?? null };
  const file = supervisorLockPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ pid, version, started_at: new Date().toISOString() })}\n`, { mode: 0o600 });
  return { ok: true, release: () => { try { if (readSupervisorLock(env)?.pid === pid) rmSync(file, { force: true }); } catch { /* ignore */ } } };
}

export function supervisorStatus(env = process.env) {
  const l = readSupervisorLock(env);
  const running = !!(l && pidAlive(l.pid));
  return { running, pid: running ? l.pid : null, version: running ? (l.version ?? null) : null };
}

/** 总管 + 各平台的状态（不打印 token）。 */
export function platformStatuses(env = process.env) {
  const sup = supervisorStatus(env);
  const platforms = listPlatforms(env).map((p) => {
    let lock = null;
    try { lock = JSON.parse(readFileSync(platformLockFile(p.id, env), "utf8")); } catch { /* 没锁 */ }
    const running = !!(lock && Number.isInteger(lock.pid) && pidAlive(lock.pid));
    return { ...p, running, pid: running ? lock.pid : null, lockVersion: running ? (lock.version ?? null) : null, exitReason: readPlatformExitReason(p.id, env) };
  });
  return { supervisor: sup, platforms };
}

/** 等总管起来（拿锁、版本对得上），最多 ms 毫秒；拿不到返回 null。 */
export async function waitSupervisorHolder({ env = process.env, version = null, ms = 10_000, step = 200 } = {}) {
  for (let t = 0; ; t += step) {
    const l = readSupervisorLock(env);
    if (l && l.pid !== process.pid && pidAlive(l.pid) && (!version || l.version === version)) return l;
    if (t >= ms) return null;
    await sleep(step);
  }
}

/** 停一个进程（SIGTERM，最多 5 秒，不行再 SIGKILL）。 */
async function stopPid(pid) {
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
  if (pidAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* 已经没了 */ } }
}

/** 用户命令 stop：先停总管（它会带着停子进程），再兜底清掉还活着的平台子进程。 */
export async function stopSupervisorAndChildren(env = process.env) {
  const stopped = [];
  const sup = supervisorStatus(env);
  if (sup.running && sup.pid && sup.pid !== process.pid) { await stopPid(sup.pid); stopped.push(sup.pid); }
  await sleep(300);
  for (const p of configuredPlatforms(env)) {
    let lock = null;
    try { lock = JSON.parse(readFileSync(platformLockFile(p.id, env), "utf8")); } catch { /* 没锁 */ }
    if (lock && Number.isInteger(lock.pid) && lock.pid !== process.pid && pidAlive(lock.pid)) { await stopPid(lock.pid); stopped.push(lock.pid); }
  }
  return stopped;
}

/** 停某个平台子进程（不改 .stopped 标记；由调用方决定）。 */
export async function stopPlatformProcess(id, env = process.env) {
  const pid = validatePlatformId(id);
  let lock = null;
  try { lock = JSON.parse(readFileSync(platformLockFile(pid, env), "utf8")); } catch { /* 没锁 */ }
  if (lock && Number.isInteger(lock.pid) && lock.pid !== process.pid && pidAlive(lock.pid)) { await stopPid(lock.pid); return lock; }
  return null;
}

export function markPlatformStopped(id, env = process.env) {
  const file = platformStoppedMarker(id, env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ stopped_at: new Date().toISOString() })}\n`, { mode: 0o600 });
}
export function unmarkPlatformStopped(id, env = process.env) {
  try { rmSync(platformStoppedMarker(id, env), { force: true }); } catch { /* ignore */ }
}

// @意图-zze7p2(2026-12-23): 只看「配对身份」——server/device_id/token/platform/name 的 sha256；
//   子运行器自己会写 config（bot_dirs 选目录、search、official 令牌刷新，CLI set-dir），那些不重启子进程；
//   只有重新配对／--replace 改了身份（或直接改坏配置）才重启。
function profileSig(p) {
  try {
    const cfg = JSON.parse(readFileSync(p.configFile, "utf8"));
    const identity = JSON.stringify([cfg?.server ?? "", cfg?.device_id ?? "", cfg?.token ?? "", cfg?.platform ?? "", cfg?.name ?? ""]);
    return createHash("sha256").update(identity).digest("hex");
  } catch { return "unreadable"; }
}

/**
 * 总管主循环。返回 { stop(), done, alreadyRunning?, status() }。
 * deps 可注入（测试用）：spawnFn / selfUpdate / switchCurrent / scanMs / restartBaseMs / restartMaxMs / now。
 */
export function runSupervisor({
  env = process.env,
  version = "0.0.0",
  runnerScript,
  spawnFn = spawn,
  platform = process.platform,
  scanMs = SUPERVISOR_SCAN_MS,
  restartBaseMs = SUPERVISOR_RESTART_BASE_MS,
  restartMaxMs = SUPERVISOR_RESTART_MAX_MS,
  selfUpdate = null,
  switchCurrent: switchCur = switchCurrent,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  if (!runnerScript) throw new Error("总管缺少运行器脚本路径");
  const lock = takeSupervisorLock(env, { version });
  if (!lock.ok) {
    log(`总管已经在跑（进程 ${lock.pid}）。`);
    const done = Promise.resolve("already-running");
    return { alreadyRunning: true, stop: async () => done, done, status: () => supervisorStatus(env) };
  }

  /** 平台 id → { id, child, pid, sig, attempt, startedAt, stopping, disabled, exited, restartTimer } */
  const slots = new Map();
  let stopping = false;
  let handedOff = false;
  let scanTimer = null;
  let updatePromise = null;
  let handOffPromise = null;
  let locked = true;
  let lockRelease = lock.release;
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });
  const releaseLock = () => { if (locked) { locked = false; try { lockRelease(); } catch { /* ignore */ } } };

  function spawnChildFor(p) {
    const logFile = path.join(p.dir, "logs", "runner.log");
    mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    try { if (statSync(logFile).size > LOG_MAX_BYTES) truncateLogIfBig(logFile); } catch { /* 新文件 */ }
    const fd = openSync(logFile, "a", 0o600);
    const childEnv = { ...platformEnvFor(p.id, env), AGENT_RUNNER_LAUNCHD: "1", AGENT_RUNNER_SUPERVISED: "1" };
    try {
      return spawnFn(process.execPath, [runnerScript, "start"], { cwd: p.dir, env: childEnv, stdio: ["ignore", fd, fd, "ipc"], windowsHide: true });
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  function startIntoSlot(slot, p) {
    const child = spawnChildFor(p);
    slot.child = child;
    slot.pid = child?.pid ?? null;
    slot.exited = false;
    slot.stopping = false;
    slot.disabled = false;
    slot.sig = profileSig(p);
    slot.startedAt = now();
    clearPlatformExitReason(slot.id, env); // 子进程真起来了，清掉旧的退出原因
    child.on?.("message", (m) => { void onChildMessage(slot, m); });
    child.on?.("exit", (code, signal) => onChildExit(slot, code, signal));
    child.on?.("error", (e) => log(`平台 ${slot.id} 子进程出错：${e?.message ?? e}`));
    log(`平台 ${slot.id} 子进程已启动（PID ${slot.pid ?? "?"}）`);
  }

  function newSlot(p) {
    return { id: p.id, child: null, pid: null, sig: profileSig(p), attempt: 0, startedAt: now(), stopping: false, disabled: false, exited: false, restartTimer: null };
  }

  async function killChild(slot) {
    const child = slot.child;
    if (!child) return;
    slot.stopping = true;
    try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
    const deadline = Date.now() + 3000;
    while (!slot.exited && Date.now() < deadline) {
      if (child.exitCode !== null && child.exitCode !== undefined) break;
      if (child.signalCode) break;
      if (child.pid && !pidAlive(child.pid)) break;
      await sleep(20);
    }
    if (!slot.exited) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      const till = Date.now() + 1000;
      while (!slot.exited && Date.now() < till) await sleep(20);
    }
    slot.child = null;
    slot.pid = null;
  }

  async function stopSlot(slot) {
    if (!slots.has(slot.id)) return;
    slot.stopping = true;
    clearTimeout(slot.restartTimer);
    slot.restartTimer = null;
    await killChild(slot);
    if (slots.get(slot.id) === slot) slots.delete(slot.id);
  }

  async function stopAllChildren() {
    for (const slot of slots.values()) { slot.stopping = true; clearTimeout(slot.restartTimer); slot.restartTimer = null; }
    await Promise.all([...slots.values()].map((s) => killChild(s)));
    slots.clear();
  }

  function onChildExit(slot, code, signal) {
    slot.exited = true;
    if (stopping || handedOff || slot.stopping) return;
    if (slots.get(slot.id) !== slot) return;
    slot.child = null;
    slot.pid = null;
    if (code === 0) {
      slot.disabled = true;
      const message = `子进程正常退出（被网页断开／令牌失效／被顶掉），需重新配对或 start --platform ${slot.id} 后恢复`;
      try { writePlatformExitReason(slot.id, env, { kind: "exit0", code, signal: signal ?? null, at: new Date().toISOString(), sig: slot.sig, message }); } catch { /* 写不了也不影响停用 */ }
      log(`平台 ${slot.id} ${message}，不再拉起`);
      return;
    }
    if (slot.disabled) return;
    const ranMs = now() - slot.startedAt;
    slot.attempt = ranMs > 30_000 ? 1 : (slot.attempt ?? 0) + 1;
    const delay = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.max(0, slot.attempt - 1));
    log(`平台 ${slot.id} 子进程异常退出（code=${code ?? "-"} signal=${signal ?? "-"}），${delay}ms 后重启（第 ${slot.attempt} 次）`);
    clearTimeout(slot.restartTimer);
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = null;
      if (stopping || handedOff || slot.disabled) return;
      const p = configuredPlatforms(env).find((x) => x.id === slot.id);
      if (!p || p.stopped) return;
      try { startIntoSlot(slot, p); }
      catch (e) {
        log(`平台 ${slot.id} 重启失败：${e?.message ?? e}`);
        slot.attempt += 1;
        const again = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.max(0, slot.attempt - 1));
        slot.restartTimer = setTimeout(() => onChildExit(slot, 1, null), 0); // 走同一套退避（下次按 attempt 再排）
        void again;
      }
    }, delay);
  }

  function reply(slot, msg) {
    const child = slot?.child;
    if (child && typeof child.send === "function") { try { child.send(msg); } catch { /* 子进程已退出 */ } }
  }

  async function handleUpdateRequest(slot, msg) {
    const id = msg?.id;
    if (stopping || handedOff) { reply(slot, { type: "supervisor_update_result", id, ok: false, error: "总管正在停止" }); return; }
    if (!selfUpdate) { reply(slot, { type: "supervisor_update_result", id, ok: false, error: "这个运行器不支持自更新" }); return; }
    if (!updatePromise) {
      updatePromise = (async () => {
        try {
          // installCopy 到共享根 bin/<版本>/（不切指针、不拉子进程；由总管统一切版本并换新总管）
          const r = await selfUpdate({ env, platform, spawnNext: async () => {} });
          return r && typeof r === "object" ? r : { ok: false, error: "自更新返回异常" };
        } catch (e) { return { ok: false, error: e?.message ?? String(e) }; }
      })();
    }
    const r = await updatePromise;
    const result = r?.ok === true ? { ok: true, version: r.version } : { ok: false, error: r?.error ?? "升级失败" };
    reply(slot, { type: "supervisor_update_result", id, ...result });
    if (result.ok) void handOffToNewVersion(result.version);
    else updatePromise = null;
  }

  function onChildMessage(slot, msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "supervisor_update") void handleUpdateRequest(slot, msg);
  }

  function handOffToNewVersion(newVersion) {
    if (handOffPromise) return handOffPromise;
    handOffPromise = (async () => {
      if (stopping || handedOff) return;
      handedOff = true;
      if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
      log(`升级到 ${newVersion}：先停所有平台子进程，再切到新版本并拉起新总管`);
      await sleep(100); // 让刚发的 self_update_result 先写出去（子进程还要把它转给服务器）
      await stopAllChildren();
      let nextScript = null;
      try { nextScript = switchCur({ version: newVersion, env, platform }); }
      catch (e) { log(`切当前版本失败：${e?.message ?? e}`); }
      if (!nextScript) nextScript = path.join(runnerHome(env), "bin", newVersion, "runner.mjs");
      releaseLock();
      let spawned = null;
      let lastErr = null;
      for (let i = 0; i < 3 && !spawned; i++) {
        try {
          spawned = spawnFn(process.execPath, [nextScript, "supervisor"], { detached: true, stdio: "ignore", env: { ...env }, windowsHide: true });
          spawned?.on?.("error", (e) => log(`新总管进程出错：${e?.message ?? e}`));
        } catch (e) { lastErr = e; await sleep(200); }
      }
      if (spawned) {
        spawned.unref?.();
        log(`新总管已拉起（${nextScript}）`);
        doneResolve("self-updated");
        return;
      }
      // @意图-zze7p2(2026-12-23): 新总管拉不起来时不要丢下全部平台：拿回总管锁，继续用旧总管带旧子进程。
      log(`拉起新总管失败（${lastErr?.message ?? lastErr ?? "未知"}），回退：旧总管继续带平台子进程`);
      try {
        const again = takeSupervisorLock(env, { version });
        if (again.ok) { lockRelease = again.release; locked = true; }
      } catch { /* 拿不回锁只能继续扫 */ }
      handedOff = false;
      syncProfiles();
      if (!scanTimer && !stopping) scanTimer = setInterval(syncProfiles, scanMs);
    })();
    return handOffPromise;
  }

  function syncProfiles() {
    if (stopping || handedOff) return;
    let profiles = [];
    try { profiles = configuredPlatforms(env); } catch (e) { log(`扫描平台目录失败：${e?.message ?? e}`); return; }
    const seen = new Set();
    for (const p of profiles) {
      seen.add(p.id);
      const slot = slots.get(p.id);
      if (p.stopped) {
        if (slot && !slot.stopping) { log(`平台 ${p.id} 已手动停用，停掉子进程`); void stopSlot(slot); }
        continue;
      }
      const sig = profileSig(p);
      const exitReason = readPlatformExitReason(p.id, env);
      if (!slot) {
        if (exitReason) {
          // 正常退出后未恢复：身份没变就不自动拉起；重新配对/改了身份才清掉并拉起
          if (!exitReason.sig || exitReason.sig === sig) continue;
          clearPlatformExitReason(p.id, env);
        }
        const s = newSlot(p);
        slots.set(p.id, s);
        try { startIntoSlot(s, p); }
        catch (e) {
          log(`平台 ${p.id} 启动失败：${e?.message ?? e}`);
          s.attempt = 1;
          s.restartTimer = setTimeout(() => { s.restartTimer = null; if (!stopping && !handedOff) { try { startIntoSlot(s, p); } catch { /* 下轮扫描再试 */ } } }, restartBaseMs);
        }
        continue;
      }
      if (sig !== slot.sig && !slot.stopping) {
        // 重新配对／身份变了：清旧退出原因，停旧子进程，下一轮按新配置起
        log(`平台 ${p.id} 配对身份有变化，重启子进程`);
        clearPlatformExitReason(p.id, env);
        clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
        slot.disabled = false;
        slot.attempt = 0;
        slot.sig = sig;
        if (slot.child) void stopSlot(slot).then(() => { if (!stopping && !handedOff) syncProfiles(); });
        else { slot.sig = sig; try { startIntoSlot(slot, p); } catch { /* 下轮再试 */ } }
        continue;
      }
      if (slot.disabled) {
        // start --platform 清掉了退出原因文件（或重新配对已清）→ 恢复自动拉起
        if (exitReason) continue;
        log(`平台 ${p.id} 的退出停用已解除，重新拉起子进程`);
        slot.disabled = false;
        slot.attempt = 0;
      }
      // 没有子进程也没有待重启定时器（例如手动停用解除后、或重启定时器撞上停用标记后）→ 重新拉起
      if (!slot.stopping && !slot.child && !slot.restartTimer && !slot.disabled) {
        try { startIntoSlot(slot, p); } catch (e) {
          log(`平台 ${p.id} 启动失败：${e?.message ?? e}`);
          slot.attempt = 1;
          slot.restartTimer = setTimeout(() => { slot.restartTimer = null; if (!stopping && !handedOff) { try { startIntoSlot(slot, p); } catch { /* 下轮扫描再试 */ } } }, restartBaseMs);
        }
      }
    }
    for (const [id, slot] of [...slots]) {
      if (!seen.has(id) && !slot.stopping) { log(`平台 ${id} 的配置已移除，停掉子进程`); void stopSlot(slot); }
    }
  }

  async function stop() {
    if (stopping) return done;
    stopping = true;
    if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
    await stopAllChildren();
    releaseLock();
    doneResolve("stopped");
    return done;
  }

  syncProfiles();
  if (!handedOff) scanTimer = setInterval(syncProfiles, scanMs);
  if (scanTimer && typeof scanTimer.unref === "function") { /* 不能 unref：总管要靠它保活扫描 */ }

  return { stop, done, status: () => supervisorStatus(env) };
}
