begin;

alter table public.merchants add column network_enabled boolean not null default false;
alter table public.gift_cards
  alter column merchant_id drop not null,
  add column test_reference text unique,
  add constraint hanabaranah_test_reference_format
    check (test_reference is null or test_reference ~ '^test_[A-Za-z0-9_-]{1,90}$'),
  add constraint hanabaranah_network_test_only
    check (merchant_id is not null or (test_reference is not null and stripe_payment_intent is null));

create function public.issue_test_card(
  p_reference text, p_cents integer, p_merchant uuid,
  p_giftee_hash text, p_gifter_hash text, p_view_hash text
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  card_uuid uuid;
  issuance public.ledger;
begin
  if p_reference is null or p_reference !~ '^test_[A-Za-z0-9_-]{1,90}$'
    or p_cents is null or p_cents not between 1 and 200000 then
    raise sqlstate 'PT400' using message = 'Invalid test card reference or amount';
  end if;

  insert into public.gift_cards (merchant_id, initial_cents, balance_cents, test_reference)
  values (p_merchant, p_cents, p_cents, p_reference)
  on conflict (test_reference) do nothing
  returning id into card_uuid;
  if not found then
    raise sqlstate 'PT409' using message = 'Test card reference already used';
  end if;

  insert into public.card_tokens (token_hash, card_id, role) values
    (p_giftee_hash, card_uuid, 'giftee'), (p_gifter_hash, card_uuid, 'gifter'),
    (p_view_hash, card_uuid, 'merchant_view');
  issuance := public._ledger_append(card_uuid, 'issue', p_cents, p_cents, p_merchant, 'test-issue:' || p_reference);
  return json_build_object('card_id', card_uuid, 'genesis_hash', issuance.entry_hash, 'test_mode', true);
exception when foreign_key_violation then
  raise sqlstate 'PT404' using message = 'Merchant not found';
end;
$$;

create or replace function public.view_card(p_token_hash text) returns json
language sql security invoker stable set search_path = ''
as $$
  select json_build_object(
    'card_id', c.id, 'role', t.role, 'merchant', m.name,
    'scope', case when c.merchant_id is null then 'network' else 'single_merchant' end,
    'balance_cents', c.balance_cents, 'initial_cents', c.initial_cents,
    'currency', c.currency, 'status', c.status, 'issued_at', c.created_at,
    'design_path', c.design_path, 'test_mode', c.test_reference is not null
  )
  from public.card_tokens t
  join public.gift_cards c on c.id = t.card_id
  left join public.merchants m on m.id = c.merchant_id
  where t.token_hash = p_token_hash and t.revoked_at is null;
$$;

create or replace function public.redeem_card(
  p_token_hash text, p_merchant_key_hash text, p_amount int, p_idem text
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  card_uuid uuid;
  card public.gift_cards;
  merchant public.merchants;
  entry public.ledger;
  receipt_key text;
  replayed boolean := false;
begin
  if p_amount is null or p_amount not between 1 and 200000
    or p_idem is null or p_idem !~ '^[A-Za-z0-9_-]{1,128}$' then
    raise sqlstate 'PT400' using message = 'Invalid redemption amount or request key';
  end if;

  select * into merchant from public.merchants
  where redeem_key_hash = p_merchant_key_hash for share;
  if not found then
    raise sqlstate 'PT401' using message = 'Merchant not authorized';
  end if;

  select card_id into card_uuid from public.card_tokens
  where token_hash = p_token_hash and role = 'giftee' and revoked_at is null for share;
  if not found then
    raise sqlstate 'PT404' using message = 'Recipient card not found';
  end if;

  receipt_key := 'redeem:' || merchant.id || ':' || p_idem;
  perform pg_advisory_xact_lock(hashtextextended(receipt_key, 0));
  select * into strict card from public.gift_cards where id = card_uuid for update;

  if (card.merchant_id is null and not merchant.network_enabled)
    or (card.merchant_id is not null and card.merchant_id <> merchant.id) then
    raise sqlstate 'PT403' using message = 'Card is not valid at this merchant';
  end if;

  -- Old single-shop receipts stored the request key without a merchant prefix.
  select * into entry from public.ledger
  where idempotency_key = receipt_key
    or (idempotency_key = p_idem and merchant_id = merchant.id and kind = 'redeem')
  order by (idempotency_key = receipt_key) desc
  limit 1;
  if found then
    if entry.card_id <> card.id or entry.amount_cents <> -p_amount then
      raise sqlstate 'PT409' using message = 'Request key already used for another redemption';
    end if;
    replayed := true;
  else
    if card.status <> 'active' or card.balance_cents < p_amount then
      raise sqlstate 'PT409' using message = 'Card is inactive or has insufficient balance';
    end if;

    update public.gift_cards set balance_cents = balance_cents - p_amount where id = card.id;
    entry := public._ledger_append(
      card.id, 'redeem', -p_amount, card.balance_cents - p_amount, merchant.id, receipt_key
    );
  end if;

  return json_build_object(
    'status', case when replayed then 'duplicate' else 'ok' end,
    'balance_after', entry.balance_after, 'entry_hash', entry.entry_hash, 'at', entry.created_at
  );
end;
$$;

create function public.redeem_test_card(
  p_token_hash text, p_merchant_key_hash text, p_amount int, p_idem text
) returns json
language plpgsql security invoker set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.card_tokens token
    join public.gift_cards card on card.id = token.card_id
    where token.token_hash = p_token_hash and card.test_reference is not null
  ) then
    raise sqlstate 'PT404' using message = 'Test card not found';
  end if;
  return public.redeem_card(p_token_hash, p_merchant_key_hash, p_amount, p_idem);
end;
$$;

-- Keep credential hashes out of the browser-facing Data API.
revoke all on public.merchants, public.gift_cards, public.card_tokens, public.ledger from public, anon, authenticated;
grant select (id, name, owner_id, network_enabled, created_at) on public.merchants to authenticated;
grant select (id, merchant_id, currency, initial_cents, balance_cents, status, gifter_id, design_path, created_at)
  on public.gift_cards to authenticated;
grant select on public.ledger to authenticated;
grant select, insert, update on public.merchants, public.gift_cards, public.card_tokens to service_role;
revoke update, delete, truncate on public.ledger from service_role;
grant select, insert on public.ledger to service_role;
grant usage on sequence public.ledger_id_seq to service_role;
grant usage on schema extensions to service_role;

revoke execute on function public.issue_test_card(text, int, uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.redeem_test_card(text, text, int, text) from public, anon, authenticated;
grant execute on function public.issue_test_card(text, int, uuid, text, text, text) to service_role;
grant execute on function public.redeem_test_card(text, text, int, text) to service_role;
grant execute on function public._ledger_append(uuid, public.gc_kind, int, int, uuid, text),
  public._entry_hash(text, uuid, public.gc_kind, int, int, uuid, text, timestamptz) to service_role;

commit;
