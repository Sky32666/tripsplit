# 合账 · 一起记账

一起花的钱、一起做的生意，都算清楚。静态网页 + Supabase 云数据库，部署在 GitHub Pages。手机上「添加到主屏幕」就像 App 一样用；所有人实时同步，断网也能记，联网后自动上传。

网址：https://sky32666.github.io/tripsplit/

## 两种模式
**✈️ 旅行**：和朋友出去玩，谁付了钱、谁欠谁
- 5 种分摊方式（平均 / 按金额 / 按比例 / 按份数 / 逐项），多人一起付款
- 多币种，自动用 Wise 实时汇率；结余和统计可以换成任何币种看
- 简化债务（最少转账次数），或者按每一笔账单看谁欠谁
- 只有记账的人能改；还钱要等收钱的人点「确认收到」才算数

**🏪 做生意 / 摆摊**：一个人做，或者几个伙伴合伙
- 💼 投资：每人出了多少本金（可以一起出，钱各自保管或交给一个人管）
- 💰 收入 / 🧾 支出（进货、摊租、包装…），自动算利润、利润率、回本进度
- 🤝 股份：利润按股份分，也可以一键按投资比例设
- 分账：资金在谁手上 → 🧾 报销（自己垫的钱拿回来）→ 💸 分红 → 🏁 结业清算

## 其他
- 📷 拍收据自动填写（手机本地识别，不上传图片）
- 锁屏推送（Supabase Edge Function `hyper-function` + Web Push）
- 房间码 + 密码加入，进去前选你是谁
- 导出 Excel (CSV)，深色模式，自己选主题色
- 有新版本会自动更新（每次发布要一起改 `sw.js` 的 `C`、`index.html` 的 `APP_VER` 和 `version.json`）

## 文件
- `index.html`：整个 App
- `config.js`：Supabase 地址 + publishable key（公开的，不是密码）
- `schema.sql` / `push.sql`：在 Supabase SQL Editor 跑一次建表
- `supabase/functions/ts-notify/index.ts`：推送 + Wise 汇率（部署名 `hyper-function`）
- 本机测试：在 localhost 的浏览器里 `localStorage.setItem('lvzhang.nocloud','1')`，就完全不连云端
