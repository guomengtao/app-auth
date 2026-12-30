# 高级版购买链接与产品 ID 映射（权威台账）

> 2026-12-28 建立。目的：三条爱发电高级版商品链接与 app-auth 产品 ID 一一对应，避免链接丢失、订单无法识别产品导致发错码。
>
> 后台产品管理页：<https://app-auth.gudq.com/admin/admin_Dx23.html?tab=products>
> 映射生效点：`AFDIAN_PLAN_MAP`（Vercel production 环境变量 + 本仓 `.env`）决定「付款的套餐 → 发哪个产品 ID 的兑换码」；`auth:products`（KV HASH）决定后台产品名称；`go:mapping` 保存可统计跳转的短链。

## 权威对照表

| 产品 ID | 产品名称 | 快应用仓库 / 包名 | 爱发电商品链接（plan_id） | /go 短链 |
|---|---|---|---|---|
| `01` | Ev课程表 | `ev/class-schedule` · `com.application.watch.classschedule` | <https://ifdian.net/item/54100fe4a1e011f1a3f452540025c377> | `/go/ev-timetable` |
| `02` | EvBox 工具箱 | `ev/evbox` · `com.application.watch.evbox` | <https://ifdian.net/item/95fce392026a11f29a6b52540083324c> | `/go/evbox` |
| `03` | Ev倒数日 | `ev/countdown` · `com.application.watch.countdown` | <https://ifdian.net/item/247ad134026a11f2b33d525400c8052f> | `/go/ev-countdown` |
| `04` | Ev表盘 | `ev/ev-face` · `com.application.watch.evface` | <https://ifdian.net/item/05ffa224026b11f2946c52540083324c> | `/go/ev-face` |
| `05` | Ev单词卡 | `ev/words-g7` · `com.application.watch.evwords` | <https://ifdian.net/item/f4674daa040911f299bc52540083324c> | `/go/evwords` |

## AFDIAN_PLAN_MAP 配置值

```json
{
  "54100fe4a1e011f1a3f452540025c377": "01",
  "95fce392026a11f29a6b52540083324c": "02",
  "247ad134026a11f2b33d525400c8052f": "03",
  "05ffa224026b11f2946c52540083324c": "04",
  "f4674daa040911f299bc52540083324c": "05"
}
```

## 激活链路说明

1. 手环快应用「购买高级版」二维码直接指向上表爱发电商品链接（短 URL 利于小屏扫码）；米坛社区资源介绍使用 `/go/<slug>` 短链以获得点击统计与零操作激活 `remark` 会话归因。
2. 用户在爱发电付款后，`lib/afdian-processor.js` 用 `AFDIAN_PLAN_MAP[order.plan_id]` 得到产品 ID，并校验 `auth:products[productId]` 存在，随后按该产品 ID 生成兑换码并私信发给用户。
3. 用户凭兑换码在快应用激活；订单、兑换码、激活记录三个环节都带同一产品 ID，后台可按产品筛选对账。

## 变更记录

- 2026-12-28：`auth:products` 的 `02` 由旧值「VIP 10Pro」改为「EvBox 工具箱」；新增 `03`「Ev倒数日」、`04`「Ev表盘」；`auth:product_counter` 置为 `4`。
- 2026-12-30：新增 `05`「Ev单词卡」（`ev/words-g7` · `com.application.watch.evwords`），爱发电 plan `f4674daa040911f299bc52540083324c`，`/go/evwords` 短链已启用；`auth:product_counter` 置为 `5`。写入路径：`auth:products` HASH + `auth:product_ids` SET + `go:mapping` + `afdian:plan_map`（KV 热更新，无需重新部署即生效）；本仓 `.env` 的 `AFDIAN_PLAN_MAP` 已同步追加。**注：Vercel 生产环境变量 `AFDIAN_PLAN_MAP` 本轮未更新成功（API 网络不可达），当前线上发码依赖 KV `afdian:plan_map` 覆盖，已实测可读到 05。**
