-- Google 登录：记住每个账号有哪些账本（只有服务器函数能读写）
create table if not exists ts_accounts (
  uid uuid not null,
  trip_id text not null,
  token text not null,
  at bigint not null,
  primary key (uid, trip_id)
);
alter table ts_accounts enable row level security;
