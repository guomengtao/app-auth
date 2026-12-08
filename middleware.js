// Vercel Edge Middleware（框架无关型，使用标准 Web Request/Response API）
// 作用：未登录访问 /admin/* 任意页面 → 307 跳转到登录页 /login_aXs12.html
// 登录页位于根目录（/login_aXs12.html），不在 /admin/ 下，天然豁免。
//
// ⚠️ Edge runtime 无 Node 的 crypto.createHmac，故用 Web Crypto (crypto.subtle) 重写 HS256 验签。
// 与 lib/auth.js 的 verify 保持一致的语义：HS256 + payload.exp 必须存在且未过期。

export const config = {
  matcher: "/admin/:path*",
};

// base64url → Uint8Array
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4;
  if (pad) s += "=".repeat(4 - pad);
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// base64url → UTF-8 字符串（用于解析 payload JSON）
function b64urlToString(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4;
  if (pad) s += "=".repeat(4 - pad);
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function verifyJwtEdge(token, secret) {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;

  let key;
  try {
    key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch (e) {
    return null;
  }

  const data = new TextEncoder().encode(h + "." + p);
  const sigBytes = b64urlToBytes(sig);

  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", key, sigBytes, data);
  } catch (e) {
    return null;
  }
  if (!ok) return null;

  try {
    const payload = JSON.parse(b64urlToString(p));
    // exp 缺失或已过期 → 视为无效（与 lib/auth.js 对齐）。
    // ⚠ 本服务签发的 exp 是 **毫秒**（Date.now() + TTL），早期这里写成 exp*1000（秒口径），
    // 结果过期 token 永远能过校验；现已按毫秒比较。
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// 通行密钥会话：30 天有效期，且**滑动续期**——每次访问若已过去 24 小时以上，
// 就重签一张满 30 天的 cookie。等于"只要两周用一次就永不过期"，但闲置超过 30 天自动失效。
// 只在 Edge 里续 passkey 会话；OAuth 会话仍保持 24 小时，避免把"授权登录"也变成长期免密。
const PASSKEY_TTL_SEC = 30 * 24 * 60 * 60;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000; // 一天最多写一次 cookie，避免每个请求都塞 Set-Cookie

function bytesToB64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function strToB64url(s) {
  return bytesToB64url(new TextEncoder().encode(s));
}

// 与 lib/auth.js 的 sign 完全同构（HS256 + base64url + 毫秒 exp），只是换 Web Crypto 实现
async function signJwtEdge(payload, secret) {
  const header = strToB64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = strToB64url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(header + "." + body));
  return header + "." + body + "." + bytesToB64url(new Uint8Array(sig));
}

function withCookie(res, cookie) {
  const headers = new Headers(res.headers);
  headers.append("Set-Cookie", cookie);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default async function middleware(request) {
  const secret = process.env.JWT_SECRET;
  // 框架无关型 Edge 中间件拿到的是标准 Web Request，没有 NextRequest 的 .cookies，
  // 需自行从 Cookie 头解析（否则 request.cookies 为 undefined → 500）。
  const ck = request.headers.get("cookie") || "";
  const token = (ck.match(/(?:^|;\s*)token=([^;]*)/) || [])[1];

  const payload = token ? await verifyJwtEdge(token, secret) : null;

  if (payload) {
    // 已登录：放行（fetch(request) 将请求继续发往原目标，静态/函数皆可）
    const res = await fetch(request);

    // 滑动续期：仅限通行密钥会话，且距上次签发已超过 24 小时
    const age = Date.now() - (payload.iat || 0);
    if (secret && payload.provider === "passkey" && age > RENEW_AFTER_MS) {
      try {
        const now = Date.now();
        const jwt = await signJwtEdge(
          {
            email: payload.email,
            name: payload.name || "admin",
            provider: "passkey",
            amr: payload.amr || ["passkey"],
            iat: now,
            exp: now + PASSKEY_TTL_SEC * 1000,
          },
          secret,
        );
        return withCookie(
          res,
          "token=" + jwt + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + PASSKEY_TTL_SEC,
        );
      } catch (e) {
        // 续期失败不影响本次访问（老 cookie 仍然有效）
      }
    }
    return res;
  }

  // 未登录或 token 无效：跳登录页
  return Response.redirect(new URL("/login_aXs12.html", request.url), 307);
}
