begin;

insert into auth.users (id)
values ('11000000-0000-4000-8000-000000000001');

set local role service_role;

do $$
declare
  owner_id constant uuid := '11000000-0000-4000-8000-000000000001';
  merchant_id uuid;
  own_shop uuid;
  card uuid;
  shop_key constant text := repeat('b', 64);
  own_key constant text := repeat('c', 64);
  recipient constant text := repeat('d', 64);
  issue jsonb;
  redemption jsonb;
  refunded jsonb;
begin
  if exists (select 1 from pg_tables where schemaname = 'public' and tablename in (
    'gift_cards', 'card_tokens', 'merchants', 'ledger', 'members', 'email_verifications', 'terms_versions',
    'terms_acceptances', 'payouts', 'disputes', 'notifications', 'audit_log', 'stripe_events'
  ) and not rowsecurity) then
    raise exception 'All Hanabaranah tables must have RLS';
  end if;
  if has_table_privilege('authenticated', 'public.email_verifications', 'SELECT')
    or has_function_privilege('anon', 'public.apply_hanabaranah_test_refund(text,text,uuid,integer,boolean)', 'EXECUTE') then
    raise exception 'A server-only resource is browser-accessible';
  end if;

  insert into public.merchants (name, network_enabled, redeem_key_hash)
    values ('QA sample shop', true, shop_key) returning id into merchant_id;
  insert into public.merchants (name, network_enabled, redeem_key_hash)
    values ('QA cardholder shop', true, own_key) returning id into own_shop;
  insert into public.members (merchant_id, user_id, role) values (own_shop, owner_id, 'owner');
  issue := public.issue_test_card('test_staging_regression', 5000, null, recipient, repeat('e', 64), repeat('f', 64));
  card := (issue->>'card_id')::uuid;
  update public.gift_cards set giftee_id = owner_id where id = card;

  begin
    perform public.redeem_test_card(recipient, own_key, 500, 'self-cash-out');
    raise exception 'Self cash-out succeeded';
  exception when sqlstate 'PT403' then
    null;
  end;
  if (select balance_cents from public.gift_cards where id = card) <> 5000 then
    raise exception 'Rejected cash-out changed the balance';
  end if;

  redemption := public.redeem_test_card(recipient, shop_key, 2000, 'double-tap');
  if redemption->>'status' <> 'ok' or redemption->>'balance_after' <> '3000'
    or (public.redeem_test_card(recipient, shop_key, 2000, 'double-tap')->>'status') <> 'duplicate' then
    raise exception 'Double tap did not preserve a single redemption';
  end if;

  begin
    perform public.apply_hanabaranah_test_refund('evt_QA_excess', 're_QA_excess', card, 5000, false);
    raise exception 'Refund included spent balance';
  exception when sqlstate 'PT409' then
    null;
  end;
  begin
    perform public.apply_hanabaranah_test_refund('evt_QA_live', 're_QA_live', card, 3000, true);
    raise exception 'Live-mode refund was accepted';
  exception when sqlstate 'PT400' then
    null;
  end;

  refunded := public.apply_hanabaranah_test_refund('evt_QA_refund', 're_QA_refund', card, 3000, false);
  if refunded->>'status' <> 'ok' or refunded->>'balance_after' <> '0'
    or (public.apply_hanabaranah_test_refund('evt_QA_refund', 're_QA_refund', card, 3000, false)->>'status') <> 'duplicate'
    or (public.apply_hanabaranah_test_refund('evt_QA_refund_retry', 're_QA_refund', card, 3000, false)->>'status') <> 'duplicate' then
    raise exception 'Refund deduplication failed after partial redemption';
  end if;
  if (select count(*) from public.ledger where card_id = card) <> 3
    or (select count(*) from public.stripe_events where id like 'evt_QA_%') <> 2
    or not public.verify_chain(card) then
    raise exception 'Ledger or event history is inconsistent';
  end if;
end;
$$;

rollback;
