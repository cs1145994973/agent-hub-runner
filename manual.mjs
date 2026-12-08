// @意图#R982(2026-11-25): 手动 API key 服务商「从电脑发」的转发分支（模块独立，官方 official.mjs 只在一处入口调它）。
// 与官方 prepare 的区别：官方用占位凭据＋换真令牌＋地址白名单；手动 pi 已用真实 key 构造带鉴权请求（key 在 headers 里），
// 这里**不换鉴权**原样转发。key 不落盘：不写配置、不记含 key 的日志（只记 host）。SSRF 校验沿用服务端 checkBaseUrl 口径（https、非内网）。
// @意图-7rdmbt(2026-12-06): 本地模型——服务器转发消息带 local: true 时（king 定 B：本机＋内网＋http 都放开），http、任意端口、本机与内网地址放行
// （请求从用户自己的电脑发出，不经过服务器）；链路本地、组播、保留、未指定仍拦。不带标记时规则一字不变。
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** 手动服务商 provider 前缀：piProviderId = hub_<providerId>（非官方 id），据此走 manual 路径（其余非官方 id 仍按官方白名单拦） */
export const MANUAL_PREFIX = "hub_";
export const isManualProvider = (provider) => typeof provider === "string" && provider.startsWith(MANUAL_PREFIX);

/** 连接相关的头由本机 fetch 自算，不透传；鉴权（authorization / x-api-key / cookie）原样透传——已是真 key，不换、不改指纹 */
const HOP_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "proxy-authorization"]);

class ManualError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const v4 = (ip) => {
  const m = ip.split(".");
  if (m.length !== 4) return null;
  const b = m.map(Number);
  return b.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? b : null;
};
const v4num = (b) => ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
/** 内网/本机/保留段（与服务端 net-guard 一致；198.18.0.0/15 是 Clash fake-ip 段，不拦） */
const V4_BLOCK = [
  [0, 0, 0, 0, 8], [10, 0, 0, 0, 8], [100, 64, 0, 0, 10], [127, 0, 0, 0, 8], [169, 254, 0, 0, 16],
  [172, 16, 0, 0, 12], [192, 0, 0, 0, 24], [192, 0, 2, 0, 24], [192, 168, 0, 0, 16],
  [198, 51, 100, 0, 24], [203, 0, 113, 0, 24], [224, 0, 0, 0, 4], [240, 0, 0, 0, 4],
];
const isPrivateV4 = (b) => V4_BLOCK.some(([b0, b1, b2, b3, prefix]) => {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (v4num(b) & mask) === (v4num([b0, b1, b2, b3]) & mask);
});

/** IP 字面（v4 点分 / v6 含冒号，可带 []）是否内网/本机/保留；非 IP 返回 false（交给域名检查） */
export function isPrivateIp(raw) {
  const ip = String(raw).replace(/^\[|\]$/g, "").toLowerCase();
  const b = v4(ip);
  if (b) return isPrivateV4(b);
  if (!ip.includes(":")) return false;
  if (ip === "::1" || ip === "::") return true; // 本机 / 未指定
  if (/^f[cd]/.test(ip)) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // 链路本地 fe80::/10
  if (/^ff/.test(ip)) return true; // 组播 ff00::/8
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) { const m = v4(mapped[1]); return m ? isPrivateV4(m) : true; }
  return false;
}

/** 是否 IP 字面（决定要不要走 DNS 解析检查） */
const isIpLiteral = (host) => {
  const h = host.replace(/^\[|\]$/g, "");
  return v4(h) !== null || h.includes(":");
};

// @意图-7rdmbt(2026-12-06): 本地模型标记下运行器**永远拦**的 IPv4 段（链路本地、组播、保留、未指定）——与服务端 LOCAL_NET 一致，这几类在任何策略下都拒。
const V4_NEVER = [[0, 0, 0, 0, 8], [169, 254, 0, 0, 16], [192, 0, 0, 0, 24], [192, 0, 2, 0, 24], [198, 51, 100, 0, 24], [203, 0, 113, 0, 24], [224, 0, 0, 0, 4], [240, 0, 0, 0, 4]];
const inV4 = (b, [b0, b1, b2, b3, prefix]) => {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (v4num(b) & mask) === (v4num([b0, b1, b2, b3]) & mask);
};
/** @意图-7rdmbt(2026-12-06) R975 整改：IPv6 文本 → 16 字节（支持 :: 与末尾内嵌 IPv4）；认不出返回 null。
 *  写法与服务端 net-guard.ts 的 parseV6 相同——本地模型两边（服务端校验 / 运行器转发）的拦截段必须逐条一致。 */
function v6Bytes(raw) {
  let t = raw.toLowerCase();
  if (t.includes("%")) return null; // 带接口名的一律不认（服务端也当不能连）
  let tail = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(t);
  if (m) {
    const v4b = m[2].split(".").map(Number);
    if (v4b.length !== 4 || v4b.some((x) => !(x >= 0 && x <= 255))) return null;
    tail = v4b;
    t = m[1].endsWith("::") ? m[1] : m[1].slice(0, -1);
  }
  const halves = t.split("::");
  if (halves.length > 2) return null;
  const part = (x) => (x ? x.split(":") : []);
  const head = part(halves[0]);
  const back = halves.length === 2 ? part(halves[1]) : [];
  const groups = 8 - tail.length / 2;
  const fill = halves.length === 2 ? groups - head.length - back.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== groups)) return null;
  const hex = [...head, ...Array(fill).fill("0"), ...back];
  const out = [];
  for (const h of hex) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    const n = parseInt(h, 16);
    out.push(n >> 8, n & 255);
  }
  out.push(...tail);
  return out.length === 16 ? out : null;
}
/** @意图-7rdmbt(2026-12-06): 本地模型放行的地址：本机、内网、运营商内网与公网都放行（请求从用户自己的电脑发出）；
 *  链路本地、组播、保留、未指定、认不出的地址一律拦。
 *  R975 整改：v6 按字节判定，与服务端 net-guard.ts 的 v6Reason（LOCAL_NET 策略）逐条一致——原先按文本前缀判，
 *  IPv4 兼容地址（::a.b.c.d）、NAT64 内嵌（64:ff9b::/96）、十六进制写的 IPv4 映射（::ffff:a9fe:a9fe）、展开写的未指定与 0100::/64 会被漏放。 */
export function isLocalAllowedIp(raw) {
  const ip = String(raw).replace(/^\[|\]$/g, "").toLowerCase();
  const fam = isIP(ip);
  if (fam === 4) { const b = v4(ip); return b ? !V4_NEVER.some((r) => inV4(b, r)) : false; }
  if (fam !== 6) return false; // 认不出的地址一律拦（与服务端 blockedIp 一致）
  const bytes = v6Bytes(ip);
  if (!bytes) return false;
  const zero = (from, to) => bytes.slice(from, to).every((x) => x === 0);
  const v4ok = (b) => !V4_NEVER.some((r) => inV4(b, r));
  if (zero(0, 16)) return false; // 未指定 ::
  if (zero(0, 15) && bytes[15] === 1) return true; // 本机 ::1
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return v4ok(bytes.slice(12)); // ::ffff:a.b.c.d 按 IPv4 查
  if (zero(0, 12)) return false; // ::a.b.c.d（已废弃的 IPv4 兼容地址）
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12)) return v4ok(bytes.slice(12)); // NAT64 按内嵌 IPv4 查
  if ((bytes[0] & 0xfe) === 0xfc) return true; // 内网 ULA fc00::/7
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false; // 链路本地 fe80::/10
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // 内网 site-local fec0::/10
  if (bytes[0] === 0xff) return false; // 组播 ff00::/8
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return false; // 文档保留 2001:db8::/32
  if (bytes[0] === 0x01 && zero(1, 8)) return false; // 保留 0100::/64
  return true; // 其余全球单播
}

/** 内网域名（本机/内网后缀），字面直接拦 */
const isPrivateHostName = (host) => host === "localhost"
  || [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".private", ".intranet", ".home.arpa"].some((s) => host.endsWith(s));

const defaultResolve = (host) => dnsLookup(host, { all: true });

/** 域名解析全部地址，任一内网/保留就拦（防域名指向内网）；解析失败也拦 */
async function assertPublicHost(host, resolve) {
  let addrs;
  try { addrs = await resolve(host); } catch { throw new ManualError("blocked", `地址解析失败：${host}`); }
  for (const a of addrs ?? []) {
    const ip = typeof a === "string" ? a : a?.address;
    if (ip && isPrivateIp(ip)) throw new ManualError("blocked", `地址不允许：${host}`);
  }
}

/** @意图-7rdmbt(2026-12-06): 本地模型的域名：解析出的地址必须全是放行的（isLocalAllowedIp）；解析失败拦。 */
async function assertLocalHost(host, resolve) {
  let addrs;
  try { addrs = await resolve(host); } catch { throw new ManualError("blocked", `地址解析失败：${host}`); }
  for (const a of addrs ?? []) {
    const ip = typeof a === "string" ? a : a?.address;
    if (ip && !isLocalAllowedIp(ip)) throw new ManualError("blocked", `地址不允许：${host}`);
  }
}

/**
 * 把服务器转来的手动服务商请求改成可原样转发的 {url, init}：
 * 不带 local 标记：https、无账号密码、端口空或 443；host 非内网（字面 + 域名 DNS 解析）。
 * 带 local 标记（本地模型）：http/https、无账号密码、任意端口；本机与内网地址放行，链路本地/组播/保留/未指定仍拦。
 * headers 原样透传（真 key），去掉连接相关的头。不换鉴权、不读/不写本机凭据、不改指纹、key 不落盘。
 */
export async function prepareManual(msg, resolve = defaultResolve) {
  if (!isManualProvider(msg.provider)) throw new ManualError("unknown", "不是手动服务商");
  let url;
  try { url = new URL(String(msg.url)); } catch { throw new ManualError("blocked", "地址格式不对"); }
  const host = url.hostname.toLowerCase();
  if (msg.local === true) {
    // @意图-7rdmbt(2026-12-06): 本地模型——请求从用户自己的电脑发出，本机与内网地址放行
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) throw new ManualError("blocked", `地址不允许：${url.host || String(msg.url)}`);
    if (isIpLiteral(host)) { if (!isLocalAllowedIp(host)) throw new ManualError("blocked", `地址不允许：${host}`); }
    else await assertLocalHost(host, resolve);
  } else {
    const okProto = url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443");
    if (!okProto) throw new ManualError("blocked", `地址不允许：${url.host || String(msg.url)}`);
    if (isPrivateHostName(host) || isPrivateIp(host)) throw new ManualError("blocked", `地址不允许：${host}`);
    if (!isIpLiteral(host)) await assertPublicHost(host, resolve);
  }
  const headers = {};
  for (const pair of Array.isArray(msg.headers) ? msg.headers : []) {
    if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string") continue;
    const k = pair[0].toLowerCase();
    if (!HOP_HEADERS.has(k)) headers[k] = pair[1];
  }
  const method = typeof msg.method === "string" ? msg.method.toUpperCase() : "GET";
  const body = typeof msg.body === "string" && method !== "GET" && method !== "HEAD" ? Buffer.from(msg.body, "base64") : undefined;
  return { url: url.href, init: { method, headers, body, redirect: "manual" } };
}
