# 闪链 · 网盘链接解析工具（Vercel 版）

支持 **夸克（KK）/ 百度（BD）/ 迅雷（XL）** 分享链接解析与直链获取，带额度管控、密钥续额、Turnstile 人机验证与后台管理。

- **技术栈**：Nuxt 3 + Vue 3 + Nitro，存储用 **Upstash Redis**
- **部署方式**：推到 GitHub → Vercel 一键导入 → 创建 Upstash 数据库并关联 → 重新部署
- **UI 参考**：wpurl.cc　**解析链路参考**：CYQawa/YunX

---

## 一、快速部署

### 1. 推到 GitHub 后导入 Vercel

Vercel → **Add New → Project** → 选仓库 → Framework 自动识别为 **Nuxt.js** → 先点一次 Deploy。

> ⚠️ **第一次部署会失败，这是故意的。** 构建脚本会在检测不到数据库变量时直接中止，
> 并在 Build Logs 里打印引导。照着第 2 步建好数据库再 Redeploy 即可。
>
> 这样设计是为了避免部署出一个「能打开但每次冷启动丢光配置和额度」的假站点。

### 2. 创建 Upstash 数据库并关联（必需）

Vercel 项目 → 左侧菜单 **Storage** → 点 **Create** → 选 **Upstash** → 选 **Free** 免费套餐 → 创建。

创建完成后，在该数据库页面点右上角 **Connect to Project**，选中本项目。这一步会自动注入：

```
KV_REST_API_URL
KV_REST_API_TOKEN
```

> 同批还会注入 `REDIS_URL` / `KV_URL`，它们是 `redis://` 协议，REST 客户端用不了，**不要只配这两个**。
>
> 如果你用的是 Vercel Marketplace 搜 "Upstash Redis" 集成，注入的是旧命名
> `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` —— 程序两套都认，URL 与 TOKEN 需成对、别混用。

### 3. 重新部署

回到 **Deployments** → 最新一条右上角 **Redeploy**。

### 4. 填其他环境变量（建议）

| 变量 | 说明 |
|---|---|
| `SECRET_KEY` | 敏感配置加密主密钥，**强烈建议显式固定**。生成：`openssl rand -base64 32` |
| `ADMIN_PATH` | **后台路径**，默认 `admin`。建议改成难猜的串，见下 |
| `ADMIN_USERNAME` | 管理员账号，默认 `admin` |
| `ADMIN_PASSWORD_HASH` | bcrypt 哈希。**默认密码 `admin123`，部署后请务必改掉** |

生成密码哈希：

```bash
node -e "console.log(require('bcryptjs').hashSync('你的密码',10))"
```

### 5. 访问

- 前台：`https://你的项目.vercel.app/`
- 后台：`https://你的项目.vercel.app/<ADMIN_PATH>`，默认 `https://你的项目.vercel.app/admin`
  （登录页在 `/admin/login`；默认账号 `admin` / 密码 `admin123`）

---

## 二、后台入口说明（重要）

**前台首页不含任何指向后台的链接**，后台只能通过直接输入地址访问。

默认后台地址：

```
https://你的项目.vercel.app/admin
```

### 建议：把后台路径改成别人猜不到的

在 Vercel 的 **Environment Variables** 里加：

```
ADMIN_PATH = mgr-7f3a9c2e
```

然后 Redeploy。改完后：

- 后台变成 `https://你的项目.vercel.app/mgr-7f3a9c2e`
- 原 `/admin` 与 `/admin/login` **直接 404**
- 前台依然没有任何后台链接，爬虫和访客拿不到后台地址

> `ADMIN_PATH` 是**构建期**读取的，只写在 `.env` 里不生效，必须写在 Vercel 环境变量里并 Redeploy。

### 部署后必做的三件事

1. 登录后台 → **安全设置** → 改掉默认密码 `admin123`
2. 设 `ADMIN_PATH` 隐藏后台路径
3. 后台 → **平台凭证** → 填入夸克 / 百度 / 迅雷的 Cookie（否则只能列文件、取不了直链）

---

## 二、本地开发

```bash
npm install
cp .env.example .env      # 至少填 Upstash 两个变量；不填则走内存存储
npm run dev              # http://localhost:3000
npm run test             # 离线自测（117 项断言，强制走内存存储）
npm run build            # 生产构建
```

---

## 三、功能

### 前台

- 平台卡片（KK / BD / XL），可后台单独开关
- 链接输入（**支持直接粘贴整段分享文案**，自动抠链接 + 提取码）
- 提取码 / 解析密码 / Turnstile 人机验证
- **额度条外显**：剩余额度、进度条、当前主体（游客 / 密钥）一目了然
- **两步式解析**：先免费列出全部文件清单 → 再按需逐个 / 批量「解析直链」
- 结果列表：文件名、大小、修改时间、直链复制（带请求头提示）
- 深色模式、使用声明、主题切换
- **全站无浏览器原生弹窗**（不用 `alert` / `confirm` / `prompt`），统一自定义模态框 + Toast

### 额度体系（核心）

**★ 查询文件免费，只有解析直链才消耗额度。**

- **查询文件（列出整棵目录树）完全免费**：不消耗额度，也不受额度限制——额度用完的用户依然能把分享里的文件清单完整列出来
- **解析直链按成功条数计费**：每成功取到 1 条直链消耗 1 个额度
- **取链失败不扣额度**
- **额度不足立即停止**：批量取链过程中发现剩余额度为 0，**马上中断**，未处理的文件序号返回在 `skipped` 里，前端弹密钥框
- **先扣额度再交付**：并发下若额度被别处抢走，该条直链作废，不会超发
- 游客：按 **IP + 自然日** 计，每日额度后台可配
- 密钥：每个密钥独立额度，支持 `fixed`（固定总额）/ `daily`（按日重置）两种模式
- **原子扣减**：Lua 脚本条件自增，并发下不会超发
- 额度用尽 → 返回 HTTP 402 + `need_key` → 前端弹**自定义**密钥模态框

`POST /api/parse` 的两种模式：

| `mode` | 含义 | 是否计费 |
|---|---|---|
| `list`（默认） | 查询文件，列出整棵目录树 | ❌ 完全免费 |
| `link` | 解析 `indexes` 指定文件的直链 | ✅ 按成功条数计 |

> Turnstile token 是一次性的，因此「查询文件」必须带 token；「解析直链」作为同一会话的续请求，
> 允许凭 10 分钟内的验证标记（`yp:ts:{ip}`）免重复验证。

### 后台（7 个模块）

| 模块 | 能力 |
|---|---|
| **概览** | 今日/累计解析数、列出文件数、额度消耗、平台分布、近 7 天趋势、存储状态 |
| **站点配置** | 站点名/副标题/SEO/页脚、游客额度、密钥模式、Turnstile、限流、取链策略、平台开关 |
| **平台凭证** | 多账号 Cookie/Token 加密存储、轮询调度、失败自动停用、格式自检、连通性探测 |
| **密钥管理** | 创建（随机/自定义）、改额度、重置用量、启用/停用、设有效期、删除 |
| **解析记录** | 多条件筛选（平台/状态/IP/关键词/时间）、分页、删除、清空 |
| **访问控制** | IP 黑/白名单（支持 CIDR）、IP 消耗排行、一键封禁 |
| **安全设置** | 修改管理员密码、清理历史数据、存储状态检查 |

- 管理员密码登录（bcrypt），会话存 Redis 可吊销
- 登录防爆破：连续失败锁定
- 敏感配置（Cookie / Token / 解析密码 / Turnstile Secret / 管理员哈希）**AES-256-GCM 加密**存 Redis

---

## 四、Redis 数据模型

| Key | 类型 | 说明 |
|---|---|---|
| `yp:settings` | Hash | 全部配置项 |
| `yp:quota:{ip}:{day}` | String | 游客当日消耗（TTL 3 天） |
| `yp:quota:total:{day}` | String | 全站当日消耗 |
| `yp:keys` / `yp:key:{value}` | Set / Hash | 密钥索引与详情 |
| `yp:accts` / `yp:acct:{id}` | Set / Hash | 平台凭证 |
| `yp:logs` / `yp:log:{id}` / `yp:logcount` | List / Hash / String | 解析记录（30 天 TTL） |
| `yp:sess:{sha256(token)}` / `yp:sess:index` | String / Set | 后台会话 |
| `yp:lock:{ip}` | String | 登录锁定 |
| `yp:rl:{ip}:{action}:{minute}` | String | 分钟级限流 |
| `yp:ts:{ip}` | String | Turnstile 通过标记（TTL 600s） |
| `yp:seq:{name}` | String | 自增 ID |

---

## 五、平台凭证说明（重要）

**三家均可游客模式列目录，但取直链都需要登录态**（各家官方策略）：

| 平台 | 凭证类型 | 游客能力 | 取直链 |
|---|---|---|---|
| **夸克 KK** | Cookie（需含 `__pus` + `__puus`） | 可列目录 | ❌ 官方已限制：`pc web guest only allows single image` |
| **百度 BD** | Cookie（需 `BDUSS`，建议含 `STOKEN`） | 可列目录 | ❌ 需登录态 |
| **迅雷 XL** | Access Token（网页版 OAuth） | 可列目录（已自动处理风控 captcha） | ❌ 需登录态 |

后台「平台凭证」页有**格式自检**与**连通性探测**，填错会明确提示缺哪个字段。

多凭证会按 `失败次数 → 最近使用时间` 自动轮询，连续失败达阈值自动停用。

---

## 六、目录结构

```
.
├── nuxt.config.ts            Nuxt 配置（ssr:false 纯 SPA；ADMIN_PATH 决定后台路径）
├── vercel.json               Vercel 部署配置
├── .env.example              ★ 环境变量模板
├── app.vue
├── pages/
│   ├── index.vue             前台（查询文件 → 逐个/批量解析直链）★ 不含后台链接
│   └── admin/                后台（路由被 nuxt.config 改名为 /<ADMIN_PATH>）
│       ├── index.vue         后台主页面（7 个 Tab）
│       └── login.vue         管理员登录
├── components/
│   ├── ResultPanel.vue       结果面板（免费清单 + 逐行「解析直链」）
│   ├── QuotaBar.vue          额度条
│   ├── BaseModal.vue / ToastStack.vue / TurnstileWidget.vue
│   └── admin/                7 个后台 Tab 组件
├── composables/              useApi / useAdminApi / useToast / useTheme
├── server/
│   ├── api/
│   │   ├── parse.post.ts     ★ 解析接口（mode = list 免费 / link 计费）
│   │   ├── site.get.ts       站点信息
│   │   ├── quota.get.ts      额度查询
│   │   └── admin/[action].ts 后台接口（登录、配置、凭证、密钥、记录、访问控制）
│   ├── plugins/bootstrap.ts  启动自检（数据库变量缺失告警）+ 初始化管理员密码
│   └── utils/
│       ├── resolver.ts       ★ 解析服务层（openShare 免费列目录 / listShare / resolveLinks 计费）
│       ├── quota.ts          ★ 额度体系（Lua 原子条件扣减）
│       ├── store.ts          存储抽象（KV_REST_API_* / UPSTASH_REDIS_REST_* 双命名；生产缺变量抛错）
│       ├── config.ts         配置层（默认值 + Redis 覆盖 + 敏感键加密）
│       ├── crypto.ts         AES-256-GCM
│       ├── guard.ts          IP/名单/限流/Turnstile/同源校验
│       ├── auth.ts           管理员登录、会话、防爆破、改密
│       ├── accounts.ts       多凭证轮询与停用
│       ├── keys.ts           密钥管理
│       ├── logger.ts         解析记录
│       ├── sharelink.ts      分享文案抠链接/提取码
│       ├── http.ts / http-response.ts
│       └── drivers/          quark / baidu / xunlei（含 rand/psign、captcha_sign 签名）
├── types/index.ts
├── assets/css/               main.css / admin.css
└── scripts/
    ├── check-db-env.mjs      ★ prebuild 检查：缺数据库变量直接让部署失败
    └── selftest.ts           离线自测（117 项断言，强制内存存储）
```

---

## 七、安全说明

| 项 | 措施 |
|---|---|
| **后台入口** | **前台首页不含任何后台链接**；后台路径由 `ADMIN_PATH` 决定，改后原 `/admin` 直接 404 |
| 敏感配置 | Cookie/Token/解析密码/Turnstile Secret/管理员哈希用 **AES-256-GCM** 加密存 Redis，主密钥来自 `SECRET_KEY` |
| 后台密码 | bcrypt（bcryptjs），登录失败次数达阈值锁定 IP |
| 会话 | 随机 token 存 Redis（存 sha256，不存明文），服务端可吊销，HttpOnly + SameSite=Lax |
| CSRF | POST 同源校验（`Origin` 与 `Host` 比对） |
| 日志 | 解析记录**写入时抹掉链接里的提取码**，避免长期留存他人分享口令 |
| X-Forwarded-For | Vercel 环境由平台注入、客户端无法伪造，直接采信；自建环境仅在 `trusted_proxies` 名单内才采信 |
| 额度 | Lua 脚本原子条件自增，并发下不会超发 |

---

## 八、常见问题

**Q：部署失败了，Build Logs 里说「未检测到 Upstash Redis 环境变量」？**
A：这是**故意的拦截**。按 Build Logs 里的引导：Vercel 项目 → 左侧 **Storage** → **Create** → 选 **Upstash**（Free 套餐）→ 数据库页面右上角 **Connect to Project** → 回 **Deployments** 点 **Redeploy**。别只配 `REDIS_URL` / `KV_URL`，那两个是 `redis://` 协议，REST 客户端用不了。

**Q：后台地址是什么？首页找不到入口。**
A：首页**故意不放**后台链接（把管理面暴露给访客是大忌）。默认地址 `https://你的项目.vercel.app/admin`，登录页 `/admin/login`，默认账号 `admin` / 密码 `admin123`。强烈建议设 `ADMIN_PATH` 把路径改成难猜的串并 Redeploy，改完原 `/admin` 直接 404。

**Q：设了 `ADMIN_PATH` 但没生效？**
A：`ADMIN_PATH` 是**构建期**读取的。必须写在 Vercel 的 Environment Variables 里（写进 `.env` 不生效），然后 Redeploy。

**Q：额度扣多了 / 少了？**
A：只有**解析直链**消耗额度，按成功取到的直链条数计（1 条 = 1 个额度）；**查询文件清单永远免费**，取链失败不扣。批量取链时一旦剩余额度为 0 立即停止，未处理的文件序号会在响应 `skipped` 里返回，前端弹密钥框。

**Q：额度用完了还能看到文件列表吗？**
A：能。「查询文件」不校验额度，额度为 0 的用户依然可以把分享里的文件清单完整列出来，只是点「解析直链」时会提示输入密钥。

**Q：点「解析直链」提示「人机验证已过期」？**
A：Turnstile token 一次性。查询文件通过验证后会有 10 分钟免验证窗口；超出窗口重新完成一次验证即可。

**Q：夸克提示 `require login [pc web guest only allows single image]`？**
A：夸克官方已限制游客取链，只允许取单个图片文件。在后台「平台凭证」配置夸克 Cookie 即可。

**Q：迅雷报 `captcha_invalid`？**
A：驱动已自动处理网页版 captcha 签名（9 盐 md5）并对所有请求带 `X-Captcha-Token`。若仍出现，多为盐值轮换（约 20 天一次），更新 `server/utils/drivers/xunlei.ts` 里的 `WEB_CAPTCHA_SALTS` 即可。

**Q：改了 `ADMIN_PASSWORD_HASH` 环境变量但登录不进去？**
A：Redis 里已有首次启动写入的密码哈希。两种改法：① 在后台「安全设置」在线改密；② 删掉 Redis 里的 `yp:settings` 里的 `admin_password_hash` 字段后重新部署。

---

## 九、免责声明

本项目仅供学习交流与技术研究使用。请勿用于侵犯版权、绕过网盘服务条款或任何非法用途。使用者需自行承担因使用本工具产生的一切后果。解析出的内容版权归原作者及权利人所有，请支持正版。
