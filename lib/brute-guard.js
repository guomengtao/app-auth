// 撞库（激活码枚举）防护 —— 2026-10-06 数据分析后新增
// 背景：auth:activation_failures 累计 285 条 > auth:activation_codes 发放 195 条，
//   其中 45% 集中在两天（09-28 72 次 / 09-29 56 次），失败码为 4 位小写字母且 285 条全部唯一
//   → 符合「同一来源慢速枚举」特征（26^4 ≈ 45.7 万搜索空间偏小）。
// 已有 lib/rate-limit.js 只限制「每分钟请求数」，挡得住洪泛、挡不住慢速枚举：
//   攻击者控制在阈值以下，一天照样能试出成百上千个码。
// 本模块补的是**第二层：同一 IP 当日失败累计达到阈值即封禁**，与分钟级限流互补。
// 依赖的 redis 命令只用 get / set / del / incr / pexpire —— 均已在 lib/rate-limit.js 与 api/activate.js 中验证可用。
//
// 2026-12-05 调整（evtask-D-evclass-sche-261202-vekhkp）：
//   12-05 用户案例暴露「按 IP 封禁」误伤面过大 —— 一个用户在自家宽带上试错 20 次，
//   整条 IP 被封 6 小时，之后他新买的合法兑换码也全部 429。
//   改为**双层计数**：IP 层放宽到 30 次（仍能挡住单点枚举），新增设备层 12 次
//   （真正的枚举者换 IP 绕不过设备层），设备层封禁时长降到 30 分钟。
//   另加 resetOnSuccess：激活成功即清零计数，避免「差一次就封」的悬崖效应。

var redis = require("./redis");

// 失败计数窗口：滚动 24 小时（键带当日后缀，跨天自然重置）
var FAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
// 单个 IP 在窗口内允许的失败次数，超过即封禁
var FAIL_THRESHOLD = 30;
// 封禁时长（IP 层）
var BLOCK_MS = 6 * 60 * 60 * 1000;
// 单台设备在窗口内允许的失败次数（与 IP 层并行，取先到者）
var DEVICE_FAIL_THRESHOLD = 12;
// 设备层封禁时长：短于 IP 层，用户换网或等半小时即可恢复
var DEVICE_BLOCK_MS = 30 * 60 * 1000;
var CST_OFFSET_MS = 8 * 60 * 60 * 1000;

function beijingDayKey() {
  var d = new Date(Date.now() + CST_OFFSET_MS);
  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }
  return "" + d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
}

function safeIp(ip) {
  var s = String(ip || "").trim();
  if (!s) return "unknown";
  return s.replace(/[^0-9A-Za-z.:_-]/g, "").slice(0, 64) || "unknown";
}

function safeDevice(device) {
  var s = String(device || "").trim().toUpperCase();
  if (!s) return "";
  return s.replace(/[^0-9A-Z]/g, "").slice(0, 64);
}

// 同一块手环历史上以 4 位 / 6 位 / 32 位三种写法上报过（见 12-05 工单），
// 所以设备维度的键必须落在「全串 + 后 6 位 + 后 4 位」三个桶里，读的时候也都查一遍，
// 否则同一个用户在长写法和短写法之间切换就会绕过设备层计数。
function deviceVariants(device) {
  var dev = safeDevice(device);
  if (!dev) return [];
  var out = [dev];
  if (dev.length > 6) out.push(dev.slice(-6));
  if (dev.length > 4) out.push(dev.slice(-4));
  return out.filter(function (v, i) {
    return v.length >= 4 && out.indexOf(v) === i;
  });
}

function failKey(ip2) {
  return "auth:guard:fail:" + beijingDayKey() + ":" + ip2;
}

function blockKey(ip2) {
  return "auth:guard:block:" + ip2;
}

function deviceFailKey(dev) {
  return "auth:guard:devfail:" + beijingDayKey() + ":" + dev;
}

function deviceBlockKey(dev) {
  return "auth:guard:devblock:" + dev;
}

// 记录一次激活失败；IP 与设备各自累计，任一达到阈值即落下对应封禁键。
// 返回值仅供日志/调试，调用方可不 await。
async function noteFailure(ip, device) {
  var ip2 = safeIp(ip);
  var dev = safeDevice(device);
  var out = { blocked: false, scope: "", failures: 0, deviceFailures: 0 };

  var countKey = failKey(ip2);
  var n = await redis.incr(countKey).catch(function (e) {
    console.error("[brute-guard] incr failed:", e && e.message);
    return null;
  });
  if (n !== null) {
    if (n === 1) {
      await redis.pexpire(countKey, FAIL_WINDOW_MS).catch(function () {});
    }
    out.failures = n;
    if (n >= FAIL_THRESHOLD) {
      await redis.set(blockKey(ip2), String(Date.now() + BLOCK_MS)).catch(function (e) {
        console.error("[brute-guard] block write failed:", e && e.message);
      });
      out.blocked = true;
      out.scope = "ip";
    }
  }

  var devs = deviceVariants(device);
  if (devs.length) {
    for (var i = 0; i < devs.length; i++) {
      var devKey = deviceFailKey(devs[i]);
      var dn = await redis.incr(devKey).catch(function (e) {
        console.error("[brute-guard] device incr failed:", e && e.message);
        return null;
      });
      if (dn === null) continue;
      if (dn === 1) {
        await redis.pexpire(devKey, FAIL_WINDOW_MS).catch(function () {});
      }
      if (dn > out.deviceFailures) out.deviceFailures = dn;
      if (dn >= DEVICE_FAIL_THRESHOLD) {
        await redis.set(deviceBlockKey(devs[i]), String(Date.now() + DEVICE_BLOCK_MS)).catch(function (e) {
          console.error("[brute-guard] device block write failed:", e && e.message);
        });
        if (!out.blocked) {
          out.blocked = true;
          out.scope = "device";
        }
      }
    }
  }
  return out;
}

function readUntil(key) {
  return redis.get(key).catch(function (e) {
    console.error("[brute-guard] block read failed:", e && e.message);
    return null;
  });
}

// 查询某 IP / 设备是否处于封禁中。值里存的是到期时间戳，过期即视为解封（不依赖额外的过期命令）。
async function isBlocked(ip, device) {
  var until = await readUntil(blockKey(safeIp(ip)));
  if (until) {
    var t = parseInt(until, 10);
    if (isFinite(t) && Date.now() <= t) {
      return { blocked: true, scope: "ip", retryAfterMs: t - Date.now() };
    }
  }
  var devs = deviceVariants(device);
  for (var i = 0; i < devs.length; i++) {
    var dUntil = await readUntil(deviceBlockKey(devs[i]));
    if (!dUntil) continue;
    var dt = parseInt(dUntil, 10);
    if (isFinite(dt) && Date.now() <= dt) {
      return { blocked: true, scope: "device", retryAfterMs: dt - Date.now() };
    }
  }
  return { blocked: false };
}

// 激活成功后清零计数：避免用户前面试错若干次，后面每次成功都被「差一次就封」的悬崖盯着。
async function resetOnSuccess(ip, device) {
  var keys = [failKey(safeIp(ip))];
  deviceVariants(device).forEach(function (d) {
    keys.push(deviceFailKey(d));
  });
  await Promise.all(
    keys.map(function (k) {
      return redis.del(k).catch(function () {});
    })
  ).catch(function () {});
  return { cleared: keys };
}

module.exports = {
  noteFailure: noteFailure,
  isBlocked: isBlocked,
  resetOnSuccess: resetOnSuccess,
  safeIp: safeIp,
  safeDevice: safeDevice,
  beijingDayKey: beijingDayKey,
  FAIL_THRESHOLD: FAIL_THRESHOLD,
  BLOCK_MS: BLOCK_MS,
  FAIL_WINDOW_MS: FAIL_WINDOW_MS,
  DEVICE_FAIL_THRESHOLD: DEVICE_FAIL_THRESHOLD,
  DEVICE_BLOCK_MS: DEVICE_BLOCK_MS,
};
