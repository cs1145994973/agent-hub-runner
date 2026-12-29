// @意图-w5h4zv(2026-12-29): 自用本地 Google 附加文件（runner/oauth.google.mjs，由 node release/oauth-bundle.mjs --with-google 生成）的验证：
// 用本机假 OAuth 服务器把 Google AI Ultra（pi 自带客户端，含 DPoP 签名校验）的登录、刷新、被拒各跑一遍；不进公开仓 / npm。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FILE = process.env.OAUTH_GOOGLE_BUNDLE_FILE || "";
// @意图-w5h4zv(2026-12-29): 自用附加文件不在仓里；普通（公共）runner 全量测试没有它时跳过整组，不判失败。
const skip = !FILE || !existsSync(FILE);
const FAKE_HOSTS = new Set(["oauth2.googleapis.com"]);
let srv; let base; let realFetch; let B;
let routes = {};
const seen = [];

before(async () => {
  if (skip) return;
  srv = createServer((req, res) => {
    const [, host, ...rest] = req.url.split("/");
    const p = `/${rest.join("/")}`.split("?")[0];
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ host, path: p, method: req.method, body, auth: req.headers.authorization });
      const h = routes[`${host} ${p}`];
      const r = h ? h(new URLSearchParams(body), req) : { status: 404, json: { error: "not_found" } };
      res.writeHead(r.status ?? 200, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.json ?? {}));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}`;
  realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (FAKE_HOSTS.has(u.hostname)) return realFetch(`${base}/${u.hostname}${u.pathname}${u.search}`, init);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return realFetch(input, init);
    throw new Error(`验证测试不许连外网：${u.hostname}`);
  };
  B = await import(pathToFileURL(FILE).href);
});
after(() => { if (skip) return; globalThis.fetch = realFetch; srv?.close(); });

function interaction(answers = {}) {
  const events = [];
  const ac = new AbortController();
  return {
    events, ac,
    it: { signal: ac.signal, notify: (e) => events.push(e), prompt: async (p) => (typeof answers[p.type] === "function" ? answers[p.type](p, events) : answers[p.type] ?? "") },
  };
}
const jwt = (payload) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64")}.sig`;

test("产物只导出 googleAiUltraOAuth（自用附加文件）", { skip }, async () => {
  assert.deepEqual(Object.keys(B).sort(), ["googleAiUltraOAuth"]);
});

/** DPoP 证明校验（ES256，raw R||S）：签名验不过就抛，返回 payload。 */
function checkDpop(req, expected) {
  const h = req.headers.dpop;
  assert.ok(typeof h === "string" && h, "缺 DPoP 头");
  const [hdr, pay, sig] = h.split(".");
  const header = JSON.parse(Buffer.from(hdr, "base64url").toString());
  assert.equal(header.typ, "dpop+jwt");
  assert.equal(header.alg, "ES256");
  assert.equal(header.jwk.kty, "EC");
  assert.equal(header.jwk.crv, "P-256");
  assert.equal(typeof header.jwk.x, "string"); assert.equal(typeof header.jwk.y, "string");
  const pub = createPublicKey({ key: header.jwk, format: "jwk" });
  assert.equal(verify("sha256", Buffer.from(`${hdr}.${pay}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), true, "DPoP 签名不对");
  const payload = JSON.parse(Buffer.from(pay, "base64url").toString());
  assert.equal(payload.htm, "POST");
  assert.equal(payload.htu, "https://oauth2.googleapis.com/token");
  assert.equal(typeof payload.iat, "number");
  if (expected) Object.assign(payload, expected);
  return payload;
}

test("Google AI Ultra：pi 客户端登录（粘贴回调地址 → DPoP 换令牌）、刷新（先给 nonce 再成功）、被拒提示重新登录", { skip }, async () => {
  const seenAuth = {};
  let tokenCalls = 0;
  routes = {
    "oauth2.googleapis.com /token": (b, req) => {
      tokenCalls += 1;
      const gp = checkDpop(req);
      if (b.get("grant_type") === "authorization_code") {
        assert.equal(gp.jti, createHash("sha256").update("good-code").digest("base64url"));
        assert.equal(b.get("code"), "good-code");
        assert.equal(b.get("code_verifier")?.length > 20, true);
        assert.equal(b.get("redirect_uri"), seenAuth.redirectUri);
        assert.equal(b.get("client_id"), seenAuth.clientId);
        const idToken = jwt({ iss: "https://accounts.google.com", aud: seenAuth.clientId, nonce: seenAuth.nonce, exp: Math.floor(Date.now() / 1000) + 3600 });
        return { json: { access_token: "ga1", refresh_token: "gr1", expires_in: 3599, id_token: idToken, scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota" } };
      }
      if (b.get("grant_type") === "refresh_token") {
        if (b.get("refresh_token") === "dead") return { status: 400, json: { error: "invalid_grant", error_description: "Token has been expired or revoked." } };
        // 第一次不带 nonce → Google 回 use_dpop_nonce + DPoP-Nonce；带上后才放行（pi 的重试路径）。
        if (gp.nonce !== "n-1") return { status: 400, headers: { "dpop-nonce": "n-1" }, json: { error: "use_dpop_nonce" } };
        return { json: { access_token: "ga2", expires_in: 3599 } };
      }
      return { status: 400, json: { error: "unsupported_grant_type" } };
    },
  };
  const ix = interaction({
    manual_code: async (_p, events) => {
      const url = new URL(events.find((e) => e.type === "auth_url").url);
      assert.equal(url.hostname, "accounts.google.com");
      Object.assign(seenAuth, { state: url.searchParams.get("state"), nonce: url.searchParams.get("nonce"), redirectUri: url.searchParams.get("redirect_uri"), clientId: url.searchParams.get("client_id") });
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.match(url.searchParams.get("scope"), /generative-language\.peruserquota/);
      assert.ok(seenAuth.clientId && seenAuth.clientId.endsWith(".apps.googleusercontent.com"), "要用 pi 自带的 Google 客户端（桌面应用 client id）");
      assert.match(seenAuth.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
      return `${seenAuth.redirectUri}?code=good-code&state=${seenAuth.state}`;
    },
  });
  const cred = await B.googleAiUltraOAuth.login(ix.it);
  assert.equal(cred.access, "ga1"); assert.equal(cred.refresh, "gr1");
  assert.deepEqual([cred.dpopKey?.kty, cred.dpopKey?.crv], ["EC", "P-256"]);
  assert.equal(typeof cred.dpopKey?.d, "string");
  assert.ok(ix.events.some((e) => e.type === "info" && /Unpaid Services/.test(e.message || "")));
  assert.deepEqual(await B.googleAiUltraOAuth.toAuth(cred), { headers: { Authorization: "Bearer ga1" } });
  const next = await B.googleAiUltraOAuth.refresh(cred, AbortSignal.timeout(5000));
  assert.equal(next.access, "ga2"); assert.equal(next.dpopNonce, "n-1"); assert.equal(next.refresh, "gr1");
  assert.ok(tokenCalls >= 3);
  await assert.rejects(B.googleAiUltraOAuth.refresh({ ...cred, refresh: "dead" }, AbortSignal.timeout(5000)), /Please sign in again/);
});
