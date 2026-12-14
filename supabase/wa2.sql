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
