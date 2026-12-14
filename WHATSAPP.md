# WhatsApp 记账：一次性设定（大约 15 分钟）

设定好以后，家人在 WhatsApp 发「午餐 12」给记账号码，就会记进连接好的账本。

1. **开 Meta 开发者 App**：去 developers.facebook.com → My Apps → Create App → 选 Other → Business。建好后在 App 里加 **WhatsApp**。它会给你一个免费的测试号码，页面上也会显示 **Phone number ID**。
2. **加自己和家人的号码**：WhatsApp → API Setup → 「To」→ Manage phone number list，把要用的号码加进去（最多 5 个，每个号码会收到验证码）。只有加进去的号码才收得到回复。
3. **拿长期 token**：business.facebook.com → Settings → Users → System users → Add（Admin）→ Assign assets 选这个 App（Full control）→ Generate token。权限勾 `whatsapp_business_messaging` 和 `whatsapp_business_management`，有效期选 Never。
4. **拿 App secret**：developers.facebook.com → 你的 App → App settings → Basic → App secret → Show。
5. **填进 Supabase**：supabase.com → TripSplit 项目 → Edge Functions → Secrets，加 4 个：
   - `WA_TOKEN` = 第 3 步的 token
   - `WA_APP_SECRET` = 第 4 步的 App secret
   - `WA_NUMBER` = 测试号码，例如 `+1 555 123 4567`
   - `WA_VERIFY` = 你自己想一个字，例如 `hezhang-abc123`
6. **接上 webhook**：Meta App → WhatsApp → Configuration → Webhook → Edit
   - Callback URL：`https://zfjcylsrldnxxawxjvec.supabase.co/functions/v1/hyper-function?op=wa`
   - Verify token：第 5 步的 `WA_VERIFY`
   - 按 Verify and save，然后在 Webhook fields 订阅 **messages**。
7. **连接账本**：合账 App → 账本 → 设置 → WhatsApp 记账 → 连接。按「打开 WhatsApp 发送」，把 `link XXXXXX` 发出去就好。

用法：`午餐 12`、`grab 15.50`、`昨天 菜市场 38`，一条信息可以写好几行；回「删除」撤销上一笔，回「帮助」看用法。
摆摊账本：`面粉 30` 记成支出，`+ 营业额 350` 记成收入。
