-- 登录（WhatsApp 或 Google）：记住每个账号有哪些账本（只有服务器函数能读写）
create table if not exists ts_accounts (
  uid text not null,
  trip_id text not null,
  token text not null,
  at bigint not null,
  primary key (uid, trip_id)
);
alter table ts_accounts alter column uid type text;
-- WhatsApp 登录：App 拿一个 6 位码，用户在 WhatsApp 发「登录 123456」，App 拿到登录凭证
create table if not exists ts_login (
  code text primary key,
  nonce_hash text not null,
  expires bigint not null,
  uid text,
  label text
);
create table if not exists ts_sess (
  sess_hash text primary key,
  uid text not null,
  label text,
  created bigint not null
);
alter table ts_accounts enable row level security;
alter table ts_login enable row level security;
alter table ts_sess enable row level security;
revoke all on ts_accounts, ts_login, ts_sess from anon, authenticated;
-- 补货等主动提醒：记住怎么联系连了 WhatsApp 的人（号码或 Meta 的用户 ID）和用哪个号码发
alter table ts_wa add column if not exists wa_to text;
alter table ts_wa add column if not exists wa_phone text;
