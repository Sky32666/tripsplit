-- 合账 · 摆摊自动记账（v43）：每个摆摊账本可以开一把「只能记收款」的专用钥匙（只存指纹），和记账模板（谁收钱、怎么分）
alter table ts_rooms add column if not exists hook_hash text;
alter table ts_rooms add column if not exists hook_tpl jsonb;
