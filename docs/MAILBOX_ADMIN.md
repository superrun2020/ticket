# 邮箱管理

管理员从收件箱进入 `/admin/mailboxes`，工作区由登录会话确定。URL 中的邮箱和工作区仅用于校验和返回收件箱。更换工作区前先回到收件箱。原有「飞书绑定与通知」继续管理个人身份和订阅。

- `GET /api/admin/mailboxes` 返回当前工作区的 `workspace_id`、`workspace_name`、`tags` 和 `mailboxes`。列表含服务商、连接参数和是否允许复制密码。飞书专用密码不通过管理或客户端配置接口返回。
- `GET /api/admin/mailbox-domains` 返回 Mail2 可用的 `domains` 名称列表。
- `POST /api/admin/mail-service/mailboxes` 创建 Mail2 邮箱。提交 `workspace_id`、`domain`、`username`、`display_name`、`mailbox_tag`、`password`。新页面提交 `receive_new_mail: true`，让新邮箱接收新邮件并建单。旧入口未传此参数时保持既有建单策略。
- `POST /api/admin/feishu-mailboxes` 仅允许 GeekForest 管理员在该工作区绑定已有的飞书邮箱。需开启飞书第三方邮件客户端。使用客户端专用密码验证 IMAP 和 SMTP，读取 INBOX 的 UIDNEXT，成功后将加密凭据、邮箱和游标一起保存。验证不发送邮件。首轮从绑定时的 UIDNEXT 开始，不拉历史邮件。两类新入口接入的新邮件均不自动发送建单确认信。
- 写操作需同源、有效管理员会话和服务端配置的 `TICKET_SESSION_SECRET`。成功返回 `ok` 和 `mailbox`（含 id、email、ticket_connected）。401 需重新登录，403 检查权限、工作区和来源，409 表示地址已存在，422 检查参数或飞书客户端设置，502/503 检查邮件服务和加密配置。网络异常后先刷新核对，避免重复创建。

以下示例仅展示请求结构。使用 HTTPS 和当前管理员会话，凭据在提交时从密码输入框读取。

```js
await fetch('/api/admin/feishu-mailboxes', {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({
    workspace_id: 'geekforest', mailbox_email: 'support@example.com',
    display_name: '客服', mailbox_tag: '未分类',
    app_password: document.querySelector('#password').value
  })
})
```

发布前备份应用和 SQLite，检查生产环境与 main 的差异。启动时幂等追加 managed_feishu_mailboxes 表。回滚时恢复上一版应用文件，保留数据库、凭据表和同步游标。旧版本停止加载新绑定的飞书邮箱。
