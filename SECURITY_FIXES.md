# 安全修复记录（2026-12-29，2026-12-30 已部署并复测通过）

针对渗透测试报告 `findings-20261229-233147.md` 的 3 个漏洞。

## 部署与复测（2026-12-30 00:08 CST）

- 补齐 GitHub Actions 密钥 9 个（NAME、CUSTOM_DOMAIN、DOMAIN、ADMIN、JWT_SECRET（新生成，旧会话全部失效）、CLOUDFLARE_API_TOKEN（新建 "cloud-mail-deploy"）、CLOUDFLARE_ACCOUNT_ID、D1_DATABASE_ID、KV_NAMESPACE_ID）。注意：Cloudflare 中实际在用的库名为 `cloudmail`（D1）与 `cloudmainKV`（KV），不是 `cloud-mail`；已核对表结构与键前缀后才填入 ID，否则部署会新建空库导致数据丢失。
- 手动触发部署工作流 Run #2，1 分 41 秒成功（提交 ff332a8）。
- 线上复测（未登录）：`/api/oss/auth-uid:1`、`/api/oss/setting:`、`/api/oss/attachments/<测试 key>` 均返回 401；`/attachments/<测试 key>` 返回 HTTP 401；不存在的 key 同样 401，不再有 200/500 存在性 oracle。首页仍可正常打开（HTTP 200）。

## 修复内容

### 1. [CRITICAL] `/api/oss/*` 未授权读任意 KV key
- `mail-worker/src/security/security.js`：把 `/oss` 从全局鉴权 exclude 列表移除，
  仅保留 `/oss/static/background/`（登录页背景图）免鉴权。
- `mail-worker/src/api/r2-api.js`：重写路由。只允许
  `attachments/<32 hex>.<ext>` 与 `static/background/<32 hex>.<ext>` 两种 key，
  其余（`auth-uid:`、`setting:` 等）一律 404；附件需登录且归属当前用户
  （发件人/收件人副本）或管理员；不存在的对象返回 404，不再 500。

### 2. [HIGH] `/attachments/<key>` 未授权下载任意附件
- `mail-worker/src/index.js`：`/attachments/*` 不再绕过鉴权。需登录会话，
  前端以 `?token=<JWT>` 携带（`<img>`/`<a>` 无法发 Authorization 头），
  并校验附件归属；不存在/无权一律返回空 404，不再区分 200/500。
  Telegram 邮件查看页的 JWT（仅含 emailId）同样校验该附件属于该邮件。
- `mail-vue/src/utils/convert.js`：`cvtR2Url` 自动附加 token；
  `formatImage`（邮件正文内联图，content/index.vue 与 write/index.vue）
  同样附加 token，下载与图片预览不受影响。

### 3. [MEDIUM] 附件内容哈希 key 导致跨用户元数据覆盖
- 新附件 key 改为随机 UUID（`saveSendAtt`、`toImageUrlHtml`、收件
  `email.js`、背景图 `setBackground`），不再由 `sha256(内容)` 推导。
- `att-service.putAttIfAbsent`：对象已存在时不再覆盖其 metadata，
  保护旧的同内容共享 key。
- 文件名清洗：去掉 CR/LF、路径分隔符与控制字符并限长，避免
  Content-Disposition 头注入与 500。

### 其他
- `kv-obj-service.toObjResp`：不存在的对象返回 404 而非 null，
  消除 200/500 存在性 oracle。
- 旧附件（内容哈希 key）仍可通过鉴权+归属校验访问，功能不受影响；
  新上传的附件一律使用随机 key。

## 部署后必须手动做的事（代码修不了）

已泄露的凭据必须轮换，否则修复代码也堵不住已泄露的密钥：
1. Resend 控制台删除泄露的 API Key，重新生成并在后台设置里更新。
2. 修改管理员 `admin@porridge.cc.cd` 的密码，并建议所有用户改密。
3. 轮换 `jwt_secret`（GitHub Actions 变量/Cloudflare Worker Secret），
   使已签发的 JWT 全部失效；同时清空 KV 中 `auth-uid:*` 的 `tokens`
   数组，强制所有人重新登录。
4. 检查 Resend 发送日志，确认泄露期间有无异常发信。
