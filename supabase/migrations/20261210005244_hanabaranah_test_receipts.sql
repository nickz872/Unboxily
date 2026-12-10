begin;

create or replace function public.view_card(p_token_hash text) returns json
language sql security invoker stable set search_path = ''
as $$
  select json_build_object(
    'card_id', c.id, 'role', t.role, 'merchant', m.name,
    'scope', case when c.merchant_id is null then 'network' else 'single_merchant' end,
    'balance_cents', c.balance_cents, 'initial_cents', c.initial_cents,
    'currency', c.currency, 'status', c.status, 'issued_at', c.created_at,
    'design_path', c.design_path, 'test_mode', c.test_reference is not null
  )::jsonb || case when t.role = 'gifter' and c.test_reference is not null then
    jsonb_build_object('receipts', coalesce((
      select jsonb_agg(to_jsonb(receipt) order by receipt.id desc)
      from (
        select l.id, merchant.name as merchant, -l.amount_cents as amount_cents,
          l.balance_after, l.entry_hash, l.created_at as at
        from public.ledger l join public.merchants merchant on merchant.id = l.merchant_id
        where l.card_id = c.id and l.kind = 'redeem'
        order by l.id desc limit 20
      ) receipt
    ), '[]'::jsonb)) else '{}'::jsonb end
  from public.card_tokens t
  join public.gift_cards c on c.id = t.card_id
  left join public.merchants m on m.id = c.merchant_id
  where t.token_hash = p_token_hash and t.revoked_at is null;
$$;

commit;
