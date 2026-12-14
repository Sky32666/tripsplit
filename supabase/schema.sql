-- WhatsApp 记账：号码（只存 hash）→ 账本 + 成员；连接码 15 分钟有效
create table if not exists ts_wa (
  phone_hash text primary key,
  trip_id text not null,
  member text not null,
  tpl jsonb not null,
  last_ids text[] default '{}',
  created bigint
);
create index if not exists ts_wa_trip on ts_wa(trip_id, member);
create table if not exists ts_wa_codes (
  code text primary key,
  trip_id text not null,
  member text not null,
  tpl jsonb not null,
  expires bigint not null
);
alter table ts_wa enable row level security;
alter table ts_wa_codes enable row level security;
revoke all on ts_wa, ts_wa_codes from anon, authenticated;
-- WhatsApp：一个号码可以连好几个账本；「现在用的账本」另外存
alter table ts_wa drop constraint if exists ts_wa_pkey;
alter table ts_wa add primary key (phone_hash, trip_id);
create table if not exists ts_wa_cur (
  phone_hash text primary key,
  trip_id text,
  last_ids text[] default '{}',
  pick text[],
  pick_at bigint,
  updated bigint
);
alter table ts_wa_cur enable row level security;
revoke all on ts_wa_cur from anon, authenticated;
insert into ts_wa_cur (phone_hash, trip_id, last_ids, updated)
  select phone_hash, trip_id, last_ids, created from ts_wa on conflict do nothing;
-- WhatsApp：记住对方最后一次发信息的时间（24 小时内才能主动发），以及晚上问营业额的状态
alter table ts_wa_cur add column if not exists last_in bigint;
alter table ts_wa_cur add column if not exists phone_id text;
alter table ts_wa_cur add column if not exists ask_trip text;
alter table ts_wa_cur add column if not exists ask_at bigint;
