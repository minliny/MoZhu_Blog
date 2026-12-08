# Notion Webhook 即时发布接入指南（Education Plus / Plus）

GitHub Actions 免费仓库的 `schedule` 在高负载时可能出现数小时的调度延迟。为了在 Notion 修改文章状态后 **1～2 分钟内自动上线**，推荐使用 Notion Education Plus / Plus 自带的数据库 **Automation（Send webhook）**，经由一个零维护的免费 **Cloudflare Worker** 转发为 GitHub Actions 的 `repository_dispatch`（`notion_publish`）事件。

```text
Notion Automation / Button ──POST (X-Webhook-Secret)──▶ Cloudflare Worker ──POST /dispatches──▶ Deploy Blog
```

同时，[deploy-blog.yml](../.github/workflows/deploy-blog.yml) 仍保留 `17 */3 * * *`（每 3 小时）定时巡检作为兜底，即使忘记点同步按钮也会自动对齐。

---

## 1. 创建最小权限 GitHub Fine-grained PAT

1. 打开 GitHub `Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token`。
2. **Repository access**：选择 `Only select repositories` → 仅勾选 `minliny/minliny.github.io`。
3. **Repository permissions**：只授予 **Contents: Read and write**（调用 `/dispatches` 接口仅需此项权限）。
4. 复制生成的 Token 备用。

---

## 2. 部署 Cloudflare Worker（约 2 分钟）

1. 登录 Cloudflare Dashboard → **Workers & Pages → Create → Create Worker**（例如命名为 `blog-notion-dispatch`）。
2. 将仓库中的模板代码 [notion-webhook-worker.js](../examples/notion-webhook-worker.js) 完整粘贴进编辑器并点击 **Deploy**。
3. 进入 Worker 的 **Settings → Variables and Secrets**，添加以下变量：

| 名称 | 类型 | 示例值 | 说明 |
| --- | --- | --- | --- |
| `WEBHOOK_SECRET` | Secret | 随机 32 位字符串（如 `openssl rand -hex 24`） | Notion 请求头校验密钥 |
| `GITHUB_TOKEN` | Secret | 步骤 1 创建的 Fine-grained PAT | 仅限目标仓 `Contents: Read and write` |
| `GITHUB_REPOSITORY` | Text | `minliny/minliny.github.io` | 目标发布仓库 |
| `DISPATCH_EVENT_TYPE` | Text（可选） | `notion_publish` | 与 `deploy-blog.yml` 保持一致 |

---

## 3. 配置 Notion 数据库 Automation（状态变化即触发）

在你的博客 Notion 数据库右上角点击 **⚡ Automations → New automation**：

1. **规则一（发布上线）**：
   - **Trigger**：`Status` edited → `Published`
   - **Action**：`Send webhook`
     - URL：`https://<你的-worker-域名>.workers.dev`
     - Custom headers：`X-Webhook-Secret` = `<你的 WEBHOOK_SECRET>`
2. **规则二（撤稿下线）**：
   - **Trigger**：`Status` edited → `Draft`
   - **Action**：同上 `Send webhook`

### 可选：添加「立即同步博客」按钮（改错别字秒同步）

因为数据库 Automation 只监听属性变化，修改已发布文章的正文不会切换 `Status`。你可以在数据库上方或模板里放一个 Notion **Button** 块：

- 按钮文案：`立即同步博客`
- 动作：`Send webhook`，填相同的 Worker URL 与 `X-Webhook-Secret` Header。

以后修改已发布文章正文后点一下按钮即可立刻触发发布。

---

## 4. 验证连通性

先在终端用 `curl` 验证 Worker（替换成你的域名和密钥）：

```bash
curl -i -X POST "https://<你的-worker-域名>.workers.dev" \
  -H "X-Webhook-Secret: <你的 WEBHOOK_SECRET>"
```

预期返回 `HTTP/2 202` 与 `{"ok":true,"dispatched":"notion_publish",...}`，随后可在仓库 Actions 页面的 `Deploy Blog` 中看到 `repository_dispatch` 触发的新运行。
