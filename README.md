# Bilibili MCP Connector (Netlify / Cloud Run / Cloudflare Workers 三端共存)

从 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara) 抽取并改造的 **纯 Serverless B 站视听 MCP Connector**，专为 **Gemini App（Custom Apps / Scheduled Actions）** 与标准 MCP 客户端设计。**同一套核心代码同时支持 Netlify Edge、Google Cloud Run 与 Cloudflare Workers 三端一键部署，电脑关机照常 24 小时运行**：

- **Streamable HTTP MCP (`/mcp`) + 内置 OAuth 2.0（PKCE / 动态客户端注册）**：接入 Gemini App 自动完成授权跳转
- **视听双全看片体验**：支持视频标题、简介、官方/AI 字幕、热门评论、进度条关键帧雪碧图/封面，以及 15 分钟短期 HMAC 预签名音频流（`/media/audio`，支持 CDN 直连与 Cloud Run FFmpeg 24k 单声道 `.m4a` 自动压缩兜底）
- **B 站扫码登录页 (`/login`)**：页内输入 `MCP_AUTH_TOKEN` 通过 `Authorization: Bearer` 请求头鉴权（不写入 URL），手机哔哩哔哩 App 扫一扫即完成绑定
- **三端存储与运行时适配（核心业务 100% 共享）**：
  - **Netlify Edge + Blobs（最省心 · 免绑卡免代理零建库）**：`netlify/edge-functions/bili-mcp.js` + `@netlify/blobs`，免费额度用完硬停绝不扣费
  - **Google Cloud Run + Firestore（高扩展 · 支持 FFmpeg）**：`src/node-server.js` + 零依赖 Firestore REST 适配层，`asia-east1` 台湾直连无 `412`
  - **Cloudflare Workers + KV & D1（经典边缘部署）**：`src/worker.js` + CF KV & D1，支持静态媒体 CDN 直连、独立读代理密钥及 `412` 自动回退家宽

> [!TIP]
> **账号与社区礼仪建议**：建议使用独立小号进行授权（安卓用户可用 **Google Play 版哔哩哔哩**，与国区主号 App 共存扫码、互不顶号），既避免打乱主号推荐流，也能隔离潜在的风控影响；同时建议在账号简介中明确标明 AI 身份，尊重 UP 主与社区观众。配合内置的默认只读开关、北京时间 `01:00–07:00` 夜间静默与小时/日互动配额，让它做一只克制、礼貌冲浪的云端宠物。

---

## 一键部署（三端任选）

### 方案 A：Netlify（推荐 · 免信用卡 + 零代理 + 零建库）

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/I-hope1/bili-mcp-worker)

- **特点**：**免绑信用卡**，点击按钮后直接在网页填入 `MCP_AUTH_TOKEN` 即可部署完成；内置 **Netlify Blobs** 自动持久化 B 站凭据与记忆，无需额外建数据库；Edge 节点实测直连 B 站读接口无 `412`。
- **费用安全**：免费层按月提供 300 credits，用完自动暂停，不会产生超额扣费。
- **可选增强**：若打算长期高频发评论/点赞或美区 Edge 偶发 `412`，可在环境变量里额外填入家宽 `BILI_PROXY_URL` / `BILI_PROXY_TOKEN`。

### 方案 B：Google Cloud Run（有 GCP · 适合后续扩展 FFmpeg / 容器能力）

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run?git_repo=https://github.com/I-hope1/bili-mcp-worker)

- **特点**：部署时选择 **`asia-east1`（台湾）**，直连 B 站全套读接口（视频/字幕/雪碧图/评论/搜索/用户卡片）延迟 50–130ms 且零 `412`。
- **自动初始化**：按钮内置 `app.json` 与 `scripts/gcp-setup-firestore.sh`，自动启用 Firestore API、创建 `(default)` 数据库并配置运行账号权限。

### 方案 C：Cloudflare Workers（免信用卡 · 适合已有自建代理的用户）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/I-hope1/bili-mcp-worker)

- **特点**：免绑信用卡，自动创建 KV 与 D1；内置静态媒体 CDN 直连（图片与 ≤12MB 音频不消耗代理流量）+ 读代理 `412` 自动回退家宽。
- **注意**：Cloudflare 出口 IP 直连 B 站 API 容易遇到 `HTTP 412`，通常需要配合代理（如 Cloud Run `cloudrun/bili-read-proxy/` 或家宽 `scripts/bili-proxy-server.mjs`）。

| 对比维度 | Netlify (Edge + Blobs) | Google Cloud Run (+ Firestore) | Cloudflare Workers (+ KV/D1) |
| --- | --- | --- | --- |
| 是否需要信用卡 | **不需要**（超额硬停不扣费） | 需要绑定 GCP 结算账号 | **不需要** |
| 部署后能否直接读 B 站 | **✅ Edge 直连无 412** | **✅ `asia-east1` 直连无 412** | ❌ 通常需另配代理 |
| 是否需要手动建库/迁移 | **❌ Blobs 开箱即用** | 自动脚本建 Firestore | 自动建 KV/D1 + migration |
| 容器扩展（FFmpeg 等） | ❌ 仅 Edge 运行时 | **✅ 完整容器能力** | ❌ 仅 Workers 运行时 |

---

## MCP 工具一览

| 分类 | 工具名 | 说明 |
| --- | --- | --- |
| **只读浏览** | `bili_status` | 查看登录态、北京时间夜间静默（01:00–07:00）、风控退避与当日配额 |
| | `bili_read_video` | 读取视频标题、UP 主、分区、标签、简介、统计、分 P、官方/AI 字幕（支持分页与按秒跳转）、热门评论（含预览楼中楼）、精选弹幕摘要、关键帧雪碧图（支持三端自动裁掉空白行）/封面及音频流链接 |
| | `bili_crop_video_frame` | 服务端精准裁剪放大雪碧图指定时间点或行列区域（CF Workers 走 `env.IMAGES`、Cloud Run 走 FFmpeg，无后端自动降级返回雪碧图与精确坐标） |
| | `bili_get_comment_replies` | 展开指定主评论下的完整「楼中楼」子回复列表（支持分页） |
| | `bili_get_danmaku` | 读取视频弹幕（支持高能时段、高频刷屏梗聚合、时间区间与关键词筛选） |
| | `bili_search_videos` | 按关键词搜索 B 站视频（支持综合/最多播放/最新发布/最多弹幕/最多收藏排序与分页） |
| | `bili_search_users` | 按关键词搜索 B 站 UP 主/用户（支持默认/粉丝数/等级排序，返回简介、粉丝数与近期代表视频） |
| | `bili_get_user` | 读取 UP 主/用户的昵称、个人简介（签名）、等级、认证与粉丝/投稿/获赞统计 |
| | `bili_get_user_videos` | 获取指定 UP 主的投稿视频列表（支持按最新/最多播放/最多收藏排序及空间内关键词筛选） |
| | `bili_get_inbox` | 读取收件箱最近 `@我` / 回复 / 收到赞通知 |
| | `bili_get_dm_messages` | 读取与指定 UID 的私信历史 |
| | `bili_roam_pick` | 按关键词随机挑选未看过的视频并读取详情（适合定时巡检） |
| **主动互动** *(默认关闭)* | `bili_reply_comment` | 发表或回复评论（支持附带图片，需 `BILI_ALLOW_PUBLIC_COMMENT=true`，受时段与配额保护） |
| | `bili_send_dm` | 向白名单 UID 发文字/图片私信（需 `BILI_ALLOW_SEND_DM=true`） |
| | `bili_like_video` / `bili_like_comment` | 为视频或热评点赞（需 `BILI_ALLOW_LIKE=true`，串行节流 + 小时/日上限 + 夜间禁用） |
| **跨次记忆** | `memory_save` / `memory_search` / `memory_delete` | 持久化跨次记忆账本（自动适配 Blobs / Firestore / D1），供定时任务保持连续记忆 |

---

## 手动部署步骤

### 图片短链

在 `bili_read_video`、`bili_crop_video_frame` 或 `bili_roam_pick` 中传入布尔值 `includeImageUrls: true`，即可为图片附件生成 30 分钟有效的短链。持有链接的人可以直接下载图片。默认关闭。图片超限或写入失败时，工具会说明原因并保留附件。Firestore 部署的单图 Base64 上限为 750,000 个字符。

短链到期后立即拒绝访问。Cloudflare KV 按 TTL 清理，Netlify 在生产部署中每小时运行一次 `cleanup-images`。Cloud Run 用户请在首次部署或升级时运行下方的 Firestore 初始化脚本，为 KV 集合组的 `imageExpiresAt` 字段启用 TTL。自定义集合前缀或数据库时，运行脚本前请设置与服务一致的 `FIRESTORE_COLLECTION_PREFIX` 和 `FIRESTORE_DATABASE_ID`。Firestore 通常会在到期后 24 小时内删除文档。

### A. 手动部署到 Netlify

```bash
npm install
npx netlify deploy --prod
# 在 Netlify 站点后台 Site configuration → Environment variables 配置 MCP_AUTH_TOKEN
```

### B. 手动部署到 Google Cloud Run

```bash
# 1. 初始化 Firestore 与权限（首次执行）
GOOGLE_CLOUD_PROJECT=<你的GCP项目ID> GOOGLE_CLOUD_REGION=asia-east1 bash scripts/gcp-setup-firestore.sh

# 2. 部署到 Cloud Run（推荐 asia-east1）
gcloud run deploy bili-mcp-worker \
  --project=<你的GCP项目ID> \
  --region=asia-east1 \
  --source=. \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=3 \
  --memory=256Mi \
  --set-env-vars="MCP_AUTH_TOKEN=<你的32位随机密钥>,BILI_ALLOW_PUBLIC_COMMENT=false,BILI_ALLOW_SEND_DM=false"
```

### C. 手动部署到 Cloudflare Workers

**已有部署升级**：先运行下方的 D1 迁移命令，再部署 Worker。迁移 `0002_action_state.sql` 创建配额和巡站历史表。首次更新各项记录时沿用现有 KV 数据，此后以 D1 为准。切换期间请避免新旧版本同时执行互动任务，旧版本无法读取 D1 的新计数。

1. 复制本地私有配置并创建 KV 与 D1：
   ```bash
   cp wrangler.toml wrangler.local.toml
   npx wrangler kv namespace create BILI_KV
   npx wrangler d1 create bili-memory-db
   ```
   将输出的 `id` 和 `database_id` 填入 `wrangler.local.toml`（已被 `.gitignore` 忽略），然后初始化 D1 表结构：
   ```bash
   npx wrangler d1 migrations apply BILI_DB --remote -c wrangler.local.toml
   ```
2. 设置鉴权密钥并部署：
   ```bash
   npx wrangler secret put MCP_AUTH_TOKEN -c wrangler.local.toml
   npm run deploy:local
   ```

---

## 扫码授权与接入 Gemini App

### 1. 授权 B 站账号（扫码 / 浏览器完整 Cookie）
浏览器直接打开（Netlify / Cloud Run / Workers 域名均可）：
```text
https://<your-service-domain>/login
```
在页面中输入 `MCP_AUTH_TOKEN`（仅通过 `Authorization: Bearer` 请求头校验，不会写入 URL）：

- **日常推荐（扫码登录）**：点击 **「生成扫码二维码」**，用手机哔哩哔哩 App 扫一扫确认即可（适合只读浏览、收件箱、点赞等常规场景）。
- **防发评风控进阶（导入真实浏览器完整 Cookie）**：如果你开启了 `BILI_ALLOW_PUBLIC_COMMENT=true` 公开评论，且账号等级较低或未绑定手机号，纯扫码拿到的凭据缺少真实浏览器注册过的设备指纹（`buvid4` / `buvid_fp` / `_uuid` / `rpdid` / `x-bili-metadata-gaia-bin`），发评可能触发 B 站阿瓦隆 `state=17`（仅自己可见，他人不可见）。此时可按以下步骤一步导入真实浏览器凭据（**无需手动发测试评论**）：
  1. 用桌面浏览器登录 `https://www.bilibili.com/zh-Hans/` 并刷新一下首页；
  2. 按 `F12` 打开开发者工具 → **Network**，筛选 **`entrance`**（即 `GET /x/web-interface/dynamic/entrance`），右键该请求选择 **`Copy as fetch (Node.js)`** 或 **`Copy as cURL (bash)`**（注意不要选不带 Cookie 的普通 `Copy as fetch`；也可手动分别复制请求头中的 `Cookie` 与 `x-bili-metadata-gaia-bin`）；
  3. 回到 `/login` 展开 **「备用：手动导入 B 站 Cookie」**，直接粘贴整段片段并点击 **「验证并保存 Cookie」** 即可。系统会自动提取并持久保留整套浏览器设备指纹与 `x-bili-metadata-gaia-bin`（`SESSDATA` 有效期通常约 180 天，过期后再重新复制导入即可）。
  > 本地可通过 `npm run debug:check-fold` 抽检最近评论的公开可见状态（`state=0` / 折叠 / `state=17`）。

### 2. 接入 Gemini App
1. 打开 [gemini.google.com](https://gemini.google.com) → **Settings → Connected Apps → Custom Apps → Add a custom app**。
2. 填入 MCP Server URL：
   - **URL**: `https://<your-service-domain>/mcp`
3. 点击连接后，Gemini App 会自动触发 OAuth 2.0 发现并跳转到 `/oauth/authorize` 授权页，输入前面设置的 **`MCP_AUTH_TOKEN`** 并点击 **「确认授权并跳转回 Gemini」** 即可完成绑定。
   > 其他支持自定义 Header 的 MCP 客户端，也可以直接携带 `Authorization: Bearer <你的MCP_AUTH_TOKEN>` 调用 `/mcp`。
4. 在对话中 `@` 你的 Connector，或在 **Scheduled Actions（Task 模式）** 设置定时巡检提示词，例如：
   > “先调用 `memory_search` 查看上次巡检记录，再调用 `bili_get_inbox` 和 `bili_roam_pick` 检查新通知与推荐视频，总结重点后用 `memory_save` 记录本次结论。”

---

## 并发与计数

- `bili_roam_pick` 默认 `force=false`。即使指定 `force=true`，仍遵守北京时间夜间静默及本次传入的 `dailyMax`（默认 5，范围 0–5）。并发请求可能都读取候选视频，只有成功登记的请求会返回选题。
- 公开评论、视频赞、评论赞在提交前预占配额。上游明确拒绝时，仅回退仍属于该请求的预占。超时或响应不明时保留计数，不自动重发。并发点赞可能收到冷却提示。
- Netlify 通过强一致读取和 ETag 条件写入更新账本，Firestore 使用文档版本及创建前置条件。两者无需手动迁移。

## 本地测试

```bash
# 运行完整单元测试（覆盖 CF Workers、Netlify Blobs、Firestore、Cloud Run Node 服务与 B 站工具链）
npm test

# 本地以内存存储模式启动 Node/Cloud Run 服务
STORAGE_MODE=memory MCP_AUTH_TOKEN=dev-token npm run start:node
```

---

## 注意事项与协议

- **安全与风控**：本项目默认关闭公开评论与私信发送，请务必先配置 `MCP_AUTH_TOKEN` 再部署（未配置密钥时所有鉴权接口与 `/media/audio` 默认拒绝访问）。请合理控制请求与互动频率，避免触发 B 站风控或评论折叠，使用本项目产生的一切风险由使用者自行承担。
- **许可协议**：本项目基于 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara) 衍生改造，沿用 [PolyForm Noncommercial License 1.0.0](./LICENSE)（仅限非商业用途）。`src/bili/vendor/qrcode.js` 采用 MIT 协议。
