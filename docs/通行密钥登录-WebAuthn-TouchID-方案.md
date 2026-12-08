# 后台通行密钥登录（WebAuthn / Touch ID）方案

> 目标：在 app-auth.gudq.com 的 `/admin` 后台，用这台 Mac 的 Touch ID 免密进入，同时**永久保留** Vercel OAuth 通道作为后备。
> 上线提交：`bfdd4f8`（2026-12-07）
> 任务单：`evtask-D-evapp-auth-261207-4fwun7`

---

## 1. 出发点与诉求

原诉求是「只允许我这一台 Mac 登录，不要用 IP 白名单（IP 每次都变）」。

一个必须先讲清的事实：**浏览器里拿不到可靠的硬件标识**。UA、屏幕尺寸、字体、时区这些指纹都能伪造，而且系统或浏览器一更新就可能变，容易把自己锁在门外。所以「按机器识别」在网页里只有一条真路径——**私钥放在 Mac 的安全芯片里（Touch ID / 通行密钥）**，登录时做签名而不是出示密码。

最终选型：**WebAuthn 通行密钥（方案 B）**。备选过的另两条：

| 方案 | 严格度 | 未采用的原因 |
|---|---|---|
| A. 长期设备令牌 cookie | 中 | 令牌可被复制（浏览器配置备份、扩展、XSS），和「只此一台」有差距 |
| C. Tailscale / Cloudflare Access 网络层白名单 | 最高 | 严格但要多一层客户端依赖，改变接入方式 |
| **B. Touch ID 通行密钥** | 高（私钥在芯片内、不可导出） | **采用** |

---

## 2. 改造前的现状（决定接入点）

| 项 | 事实 |
|---|---|
| 登录方式 | 不是密码，是 **Vercel OAuth**，`/api/oauth` 只放行 `guomengtao@gmail.com` |
| 会话凭证 | 登录成功签发 **24 小时 HS256 JWT** 到 `token` cookie |
| 门禁 | `middleware.js` 只做一件事：`/admin/:path*` 验这个 JWT，无效就 307 跳 `/login_aXs12.html` |
| 存储 | `lib/redis.js`（Upstash / Postgres 代理），已有 `lib/device-token.js` |

关键结论：**通行密钥登录成功后签发的仍是同一个 `token` JWT，所以 `middleware.js` 一行都不用改**。改动面被压缩到「一个新路由 + 两个页面 + 三行白名单」。

---

## 3. 改动清单

| 文件 | 动作 | 说明 |
|---|---|---|
| `api/passkey.js` | **新增** | 6 个动作：`status` / `reg-options` / `reg-verify` / `auth-options` / `auth-verify` / `revoke` |
| `admin/passkey_k9Tw.html` | **新增** | 注册 / 重新注册 / 撤销页，天然在 `/admin/` 下受中间件保护 |
| `login_aXs12.html` | 追加 | 「用这台 Mac 的 Touch ID 登录」按钮 + 约 80 行原生 JS；OAuth 按钮原样保留 |
| `lib/auth.js` | 改 3 行 | `requireAuth` 的 provider 白名单增加 `passkey` |
| `package.json` | 加依赖 | `@simplewebauthn/server@13.1.1`（仅服务端验签用） |
| `middleware.js` | **不改** | 零风险 |

> `lib/auth.js` 那三行是必需的：原逻辑只认 `payload.provider === "vercel_oauth"`，不改的话通行密钥登录成功、但所有后台 API 仍会 401。

---

## 4. 流程

### 注册（一次性，需已登录）
```
/admin/passkey_k9Tw.html
  → POST ?action=reg-options   （服务端下发 challenge，路径 /admin/ 前缀）
  → navigator.credentials.create()   ← Touch ID 在这里弹
  → POST ?action=reg-verify    （验签 + 写库，覆盖旧凭据）
```

### 登录（日常）
```
/admin/* 被中间件拦 → 307 /login_aXs12.html
  → 页面 POST ?action=status，确认已有凭据才显示按钮
  → POST ?action=auth-options （challenge，5 分钟有效）
  → navigator.credentials.get()      ← Touch ID 在这里弹
  → POST ?action=auth-verify  → 验签通过 → 签发 token cookie（7 天）
```

---

## 5. 存储与策略

| key | 内容 |
|---|---|
| `passkey:credential` | **单个**凭据（credentialID / publicKey / counter / createdAt / lastUsedAt） |
| `passkey:challenge:<id>` | 一次性挑战，用完即删 |

几条刻意的设计选择：

1. **单凭据是硬性的**：只有一个 key，新注册直接覆盖。所以在别的设备注册会让这台立即失效——撤销权始终在用户手上。
2. **挑战不依赖 redis 过期**：本仓库 Postgres 代理模式下 `expire` 可能是空操作（见 `lib/ip-lookup.js` 注释），因此有效期写在值内（`createdAt` + 5 分钟），只依赖 `get / set / del` 三个确定可用的方法。
3. **验签函数做版本兼容**：v13 参数名是 `credential`、v12 是 `authenticator`，两条都试，避免将来升版直接挂。
4. **会话时长不同**：通行密钥登录签发 **7 天**（免密的意义就在少点几次），OAuth 仍是 **24 小时**。
5. **OAuth 通道永不删除**：任何门禁改造如果只剩一把钥匙，坏掉那天就进不去了。

---

## 6. 线上验证结果（2026-12-07）

| 检查 | 期望 | 实测 |
|---|---|---|
| `POST /api/passkey?action=auth-options` | 未注册时 409 | ✅ `409 no_passkey` |
| `POST /api/passkey?action=status`（未登录） | 401 | ✅ `401 not_authenticated` |
| `/admin/passkey_k9Tw.html` | 307 跳登录 | ✅ 307 |
| 登录页 | Touch ID 按钮与 OAuth 按钮并存 | ✅ 两者都在 |
| 首页 / 原有入口 | 200 | ✅ 未受影响 |

`409 no_passkey` 同时证明了三件事：路由生效、`@simplewebauthn/server` 依赖装好、且当前确实还没有凭据。

---

## 7. 真机步骤（只能本人操作）

1. 打开 `https://app-auth.gudq.com/login_aXs12.html`，先走一次 **Sign in with Vercel**
2. 进后台后打开 `https://app-auth.gudq.com/admin/passkey_k9Tw.html`
3. 点「在这台 Mac 上注册通行密钥」→ 按 Touch ID
4. 退出登录，回登录页，「用这台 Mac 的 Touch ID 登录」出现 → 点它 → Touch ID 进入

---

## 8. 回滚

三条，按粒度从轻到重：

| 场景 | 操作 | 生效 |
|---|---|---|
| 只想禁用通行密钥登录（保留代码） | 删除 Redis key `passkey:credential` | 立即；登录页按钮自动消失，退回纯 OAuth |
| 撤掉某个已注册设备 | 打开 `/admin/passkey_k9Tw.html` 点「撤销」 | 立即（等同删 key） |
| 完全回滚代码 | `git revert bfdd4f8 && git push` | Vercel 自动构建后生效 |

因为 `middleware.js` 未改动，回滚不会影响后台本身的可进入性。

---

## 9. 真实边界（必须知道）

macOS 上 WebAuthn 的私钥生成在 Secure Enclave 里、**导不出**，但**默认会随 iCloud 钥匙串同步到同一 Apple ID 的其他 Apple 设备**。

所以本方案的真实边界是：**「拿不到这个 Apple ID 的人进不来」**，而不是物理字面意义上的「只此一台」。单凭据策略（新注册顶掉旧的）把风险进一步收窄——在别处注册，这边立刻失效。

要真正做到字面意义的「只有这台」，只剩两条路：

- **外接硬件密钥**（YubiKey 等），私钥在独立硬件里；
- **网络层白名单**（Tailscale / Cloudflare Access），别的设备根本连不上站点。

这两条随时可叠加，不需要推翻现有实现。

---

## 10. 部署注意（踩坑记录）

`app-auth/.vercel/project.json` 里只有 `settings`、**没有 `projectId`**，导致：

- `vercel --prod` 报 `Not authorized` 或 `fetch failed`（看起来像网络问题，实际是 CLI 不知道该往哪部署）；
- `vercel link --yes --project app-auth` 跑完只写 `.env.local`，不落 `project.json`。

**结论：这个仓库优先用 `git push` 触发 Vercel 自动构建**，比 CLI 可靠，30 秒生效。判断是否生效就用 `action=auth-options` 轮询，从 404 变 409 即新版本已经跑起来。

## 有效期与滑动续期（2026-12-08 追加）

- 通行密钥登录签发 **30 天** 的 `token` cookie（原为 7 天）。
- `middleware.js` 在每次访问 `/admin/*` 时判断：若会话 `provider === "passkey"` 且距上次签发已超过 **24 小时**，就重签一张满 30 天的 cookie 回写。效果是「两周用一次就永不过期」；闲置超过 30 天自动失效。
- 只给 passkey 会话续期；OAuth 会话仍是 24 小时，不把「授权登录」变成长期免密。
- **同时修复**：中间件原来的 `exp * 1000 < Date.now()` 是秒口径，而所有签发处 `exp` 都是毫秒，导致**过期 token 仍能打开后台页面**（API 层不受影响，因为 `lib/auth.js` 用的是毫秒比较）。已改为毫秒比较。
- 实测（2026-12-08 18:4x，线上）：刚签发 → 200 不续期；已用 2 天/10 天 → 200 且续期至 30.00 天；过期 1 小时 → 307；OAuth 用满 1 天 → 307。
