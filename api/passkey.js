// /api/passkey —— Touch ID 通行密钥（WebAuthn）登录
//
// 设计约束（与 app-auth 现有鉴权保持一致）：
//   1. 登录成功后签发的仍然是 `token` cookie 里的 HS256 JWT，只是 provider 标记为 "passkey"。
//      middleware.js 只验签名与 exp、不看 provider，所以边缘中间件零改动。
//   2. lib/auth.js 的 requireAuth 对 provider 有白名单，本文件依赖其中新增的 "passkey" 分支。
//   3. **OAuth 通道永远保留**。通行密钥是加速器，不是唯一入口 —— 一把钥匙坏掉就进不去后台，
//      这种设计不可接受。
//   4. 只保留 1 个凭据：新注册直接覆盖旧记录，"只有我这台"的撤销权由此成立。
//
// 存储：lib/redis（Postgres 代理环境下 expire 可能是空操作，故 TTL 一律由值内
// createdAt 自行判定，不依赖 key 过期）。
//
// 入口位置：
//   注册 / 撤销页 → /admin/passkey_k9Tw.html（在中间件保护范围内，需先登录一次）
//   登录按钮     → /login_aXs12.html 检测到已有凭据时才显示，否则保持隐藏
//   首次部署后   → auth-options 返回 409 no_passkey 即代表"代码已生效、尚未注册"

var { sign, verify, parseCookies } = require("../lib/auth");

var RP_ID = "app-auth.gudq.com";
var ORIGIN = "https://app-auth.gudq.com";
var ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "guomengtao@gmail.com").toLowerCase();

var CRED_KEY = "passkey:credential";
var CHALLENGE_KEY = "passkey:challenge";

var CHALLENGE_TTL = 5 * 60 * 1000; // 挑战 5 分钟有效
var TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 通行密钥登录后 30 天免密（且每次访问滑动续期，见 middleware.js）

function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function b64urlToBytes(s) {
  return new Uint8Array(Buffer.from(String(s), "base64url"));
}

function readBody(req) {
  var b = req.body;
  if (!b) return {};
  if (typeof b === "string") {
    try {
      return JSON.parse(b);
    } catch (e) {
      return {};
    }
  }
  return b;
}

// 与 requireAuth 同源判断：只认本服务自签、带 exp、邮箱命中白名单的 token
function currentSession(req) {
  var cookies = parseCookies((req.headers && req.headers.cookie) || "");
  var payload = cookies["token"] ? verify(cookies["token"]) : null;
  if (!payload || !payload.email) return null;
  if (payload.email.toLowerCase() !== ADMIN_EMAIL) return null;
  if (payload.provider !== "vercel_oauth" && payload.provider !== "passkey") return null;
  return payload;
}

async function getRedis() {
  return require("../lib/redis");
}

async function readCred() {
  var redis = await getRedis();
  var raw = await redis.get(CRED_KEY);
  if (!raw) return null;
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (e) {
    return null;
  }
}

async function writeCred(rec) {
  var redis = await getRedis();
  await redis.set(CRED_KEY, JSON.stringify(rec));
}

async function readChallenge() {
  var redis = await getRedis();
  var raw = await redis.get(CHALLENGE_KEY);
  if (!raw) return null;
  try {
    var o = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!o.challenge || !o.createdAt) return null;
    if (Date.now() - o.createdAt > CHALLENGE_TTL) return null;
    return o;
  } catch (e) {
    return null;
  }
}

async function writeChallenge(challenge) {
  var redis = await getRedis();
  await redis.set(CHALLENGE_KEY, JSON.stringify({ challenge: challenge, createdAt: Date.now() }));
}

async function clearChallenge() {
  try {
    var redis = await getRedis();
    await redis.del(CHALLENGE_KEY);
  } catch (e) {}
}

var sa = null;
function webauthn() {
  if (!sa) sa = require("@simplewebauthn/server");
  return sa;
}

async function handleStatus(req, res, session) {
  var rec = await readCred();
  return json(res, 200, {
    hasPasskey: !!rec,
    deviceLabel: rec ? rec.deviceLabel || "" : "",
    createdAt: rec ? rec.createdAt || 0 : 0,
    lastUsedAt: rec ? rec.lastUsedAt || 0 : 0,
    signedInAs: session.email,
    signedInWith: session.provider,
  });
}

async function handleRegOptions(req, res) {
  var rec = await readCred();
  var options = await webauthn().generateRegistrationOptions({
    rpName: "app-auth 后台",
    rpID: RP_ID,
    userID: new Uint8Array(Buffer.from(ADMIN_EMAIL, "utf8")),
    userName: ADMIN_EMAIL,
    userDisplayName: "app-auth 管理员",
    attestationType: "none",
    excludeCredentials: rec && rec.id ? [{ id: rec.id, transports: rec.transports || [] }] : [],
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
  });
  await writeChallenge(options.challenge);
  return json(res, 200, options);
}

async function handleRegVerify(req, res) {
  var body = readBody(req);
  var credential = body.credential;
  if (!credential) return json(res, 400, { error: "missing_credential" });

  var ch = await readChallenge();
  if (!ch) return json(res, 400, { error: "challenge_expired" });

  var result;
  try {
    result = await webauthn().verifyRegistrationResponse({
      response: credential,
      expectedChallenge: ch.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: true,
    });
  } catch (e) {
    await clearChallenge();
    return json(res, 400, { error: "verify_failed", detail: String(e && e.message) });
  }

  if (!result || !result.verified || !result.registrationInfo) {
    await clearChallenge();
    return json(res, 400, { error: "not_verified" });
  }

  var info = result.registrationInfo;
  var cred = info.credential || {};
  var rec = {
    version: 1,
    id: cred.id || info.credentialID,
    publicKey: Buffer.from(cred.publicKey || info.credentialPublicKey).toString("base64url"),
    counter: typeof cred.counter === "number" ? cred.counter : 0,
    transports: (credential.response && credential.response.transports) || [],
    deviceLabel: String(body.label || "").slice(0, 60),
    createdAt: Date.now(),
    lastUsedAt: 0,
    rpId: RP_ID,
  };
  if (!rec.id || !rec.publicKey) return json(res, 400, { error: "missing_credential_material" });

  await writeCred(rec); // 单凭据：直接覆盖
  await clearChallenge();
  return json(res, 200, { ok: true, deviceLabel: rec.deviceLabel });
}

async function handleAuthOptions(req, res) {
  var rec = await readCred();
  if (!rec) return json(res, 409, { error: "no_passkey" });
  var options = await webauthn().generateAuthenticationOptions({
    rpID: RP_ID,
    allowCredentials: [{ id: rec.id, transports: rec.transports || [] }],
    userVerification: "required",
  });
  await writeChallenge(options.challenge);
  return json(res, 200, options);
}

async function handleAuthVerify(req, res) {
  var body = readBody(req);
  var credential = body.credential;
  if (!credential) return json(res, 400, { error: "missing_credential" });

  var rec = await readCred();
  if (!rec) return json(res, 409, { error: "no_passkey" });

  var ch = await readChallenge();
  if (!ch) return json(res, 400, { error: "challenge_expired" });

  var stored = {
    id: rec.id,
    publicKey: b64urlToBytes(rec.publicKey),
    counter: rec.counter || 0,
    transports: rec.transports || [],
  };

  var result = null;
  try {
    // v13 参数名为 credential；v12 为 authenticator。同时兼容，避免版本升级即挂。
    try {
      result = await webauthn().verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: ch.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: stored,
        requireUserVerification: true,
      });
    } catch (e1) {
      if (!/authenticator|credential/i.test(String(e1 && e1.message))) throw e1;
      result = await webauthn().verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: ch.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        authenticator: stored,
        requireUserVerification: true,
      });
    }
  } catch (e) {
    await clearChallenge();
    return json(res, 401, { error: "verify_failed", detail: String(e && e.message) });
  }

  if (!result || !result.verified) {
    await clearChallenge();
    return json(res, 401, { error: "not_verified" });
  }

  rec.counter = (result.authenticationInfo && result.authenticationInfo.newCounter) || rec.counter;
  rec.lastUsedAt = Date.now();
  await writeCred(rec);
  await clearChallenge();

  var jwt = sign({
    email: ADMIN_EMAIL,
    name: "admin",
    provider: "passkey",
    amr: ["passkey"],
    iat: Date.now(),
    exp: Date.now() + TOKEN_TTL_SEC * 1000,
  });

  res.setHeader(
    "Set-Cookie",
    "token=" + jwt + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + TOKEN_TTL_SEC,
  );
  return json(res, 200, { ok: true, next: "/admin/admin_Dx23.html" });
}

async function handleRevoke(req, res) {
  var redis = await getRedis();
  await redis.del(CRED_KEY);
  await clearChallenge();
  return json(res, 200, { ok: true, revoked: true });
}

module.exports = async function (req, res) {
  var body = readBody(req);
  var action = (req.query && req.query.action) || body.action || "";
  if (!action) return json(res, 400, { error: "missing_action" });

  try {
    // 公开动作：登录挽留路径，未登录也要能调
    if (action === "auth-options") return await handleAuthOptions(req, res);
    if (action === "auth-verify") return await handleAuthVerify(req, res);

    // 其余动作必须已登录（OAuth 或通行密钥任一即可）
    var session = currentSession(req);
    if (!session) return json(res, 401, { error: "not_authenticated" });

    if (action === "status") return await handleStatus(req, res, session);
    if (action === "reg-options") return await handleRegOptions(req, res);
    if (action === "reg-verify") return await handleRegVerify(req, res);
    if (action === "revoke") return await handleRevoke(req, res);

    return json(res, 400, { error: "unknown_action" });
  } catch (e) {
    console.error("[passkey]", action, e && e.message);
    return json(res, 500, { error: "server_error", detail: String(e && e.message) });
  }
};
