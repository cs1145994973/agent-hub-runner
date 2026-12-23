// @意图-zze7p2(2026-12-23): 运行器多平台档案（king 12-23 16:25 选 B）——一份安装＋一个总管自启，按平台标识各起一个
//   独立子运行器；每个平台一份 home（platforms/<id>/），config/library/edits/browser-profiles/recordings/logs 全各自独立。
//   浏览器程序本体（browser/、browsers/）由 AGENT_RUNNER_SHARED_HOME 指到共享的根 home，只装一份；各平台的登录资料仍在自己目录。
//   平台外旧的单配置用法（~/.agent-runner/config.json）完全不变。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runnerHome } from "./autostart.mjs";

/** 平台标识：字母数字开头，只允许字母数字、点、下划线、横线，最长 40 字。 */
export const PLATFORM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const PLATFORMS_DIRNAME = "platforms";

export function validatePlatformId(raw) {
  const id = typeof raw === "string" ? raw : "";
  if (!PLATFORM_ID_RE.test(id) || id === "." || id === "..") {
    throw new Error(`平台标识不合法：${JSON.stringify(raw ?? "")}。只能是字母或数字开头，最多 40 个字，用字母、数字、点、下划线、横线（例如 dev、self、buytokenhere）。`);
  }
  return id;
}

/** 共享根 home（浏览器程序本体放这里）；平台档案目录在它下面。 */
export const sharedRootHome = (env = process.env) => runnerHome(env);
export const platformsRoot = (env = process.env) => path.join(sharedRootHome(env), PLATFORMS_DIRNAME);
export const platformDirFor = (id, env = process.env) => path.join(platformsRoot(env), validatePlatformId(id));
export const platformConfigFile = (id, env = process.env) => path.join(platformDirFor(id, env), "config.json");
export const platformLockFile = (id, env = process.env) => `${platformConfigFile(id, env)}.lock`;
/** 手动停用这个平台（stop --platform 写它；总管看见就不拉；start/pair 清掉）。 */
export const platformStoppedMarker = (id, env = process.env) => path.join(platformDirFor(id, env), ".stopped");
// @意图-zze7p2(2026-12-23): 子运行器 exit 0（被网页断开／令牌失效／被顶掉）后总管不再拉起，把原因持久化在平台目录；
//   status/platforms 能显示；start --platform / pair --platform 清掉它，让总管（或前台）重新拉起。
export const platformExitReasonFile = (id, env = process.env) => path.join(platformDirFor(id, env), ".exit-reason.json");
export function readPlatformExitReason(id, env = process.env) {
  try {
    const j = JSON.parse(readFileSync(platformExitReasonFile(id, env), "utf8"));
    return j && typeof j === "object" ? j : null;
  } catch { return null; }
}
export function writePlatformExitReason(id, env = process.env, reason = {}) {
  const file = platformExitReasonFile(id, env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(reason, null, 2)}\n`, { mode: 0o600 });
}
export function clearPlatformExitReason(id, env = process.env) {
  try { rmSync(platformExitReasonFile(id, env), { force: true }); } catch { /* ignore */ }
}

/** 子运行器用的环境：自己的 home + 自己的 config，浏览器程序本体指回共享根 home。 */
export function platformEnvFor(id, env = process.env) {
  const pid = validatePlatformId(id);
  const root = sharedRootHome(env);
  const dir = path.join(root, PLATFORMS_DIRNAME, pid);
  return {
    ...env,
    AGENT_RUNNER_HOME: dir,
    AGENT_RUNNER_CONFIG: path.join(dir, "config.json"),
    AGENT_RUNNER_SHARED_HOME: env.AGENT_RUNNER_SHARED_HOME || root,
    AGENT_RUNNER_PLATFORM: pid,
  };
}

function readConfig(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/** 列出 platforms/<id>/ 目录（含没配对的目录）。不打印 token。 */
export function listPlatforms(env = process.env) {
  const root = platformsRoot(env);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    if (!PLATFORM_ID_RE.test(id) || id === "." || id === "..") continue;
    const dir = path.join(root, id);
    const configFile = path.join(dir, "config.json");
    const configured = existsSync(configFile);
    const cfg = configured ? readConfig(configFile) : null;
    out.push({
      id, dir, configFile, configured, stopped: existsSync(path.join(dir, ".stopped")),
      server: typeof cfg?.server === "string" ? cfg.server : null,
      name: typeof cfg?.name === "string" ? cfg.name : null,
      deviceId: typeof cfg?.device_id === "string" ? cfg.device_id : null,
      platform: typeof cfg?.platform === "string" ? cfg.platform : null,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** 只返回已配对（有 config.json）的平台。 */
export const configuredPlatforms = (env = process.env) => listPlatforms(env).filter((p) => p.configured);
export const hasConfiguredPlatforms = (env = process.env) => configuredPlatforms(env).length > 0;

/** 平台档案的配置（未配 / 坏文件回 null）。 */
export function loadPlatformConfig(id, env = process.env) {
  return readConfig(platformConfigFile(id, env));
}
