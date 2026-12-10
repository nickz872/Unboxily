-- Regression for sandbox merchant onboarding and Stripe test-mode issuance/refunds.
-- Run with psql -v ON_ERROR_STOP=1 against a disposable, migrated database. Rolls back.
begin;

insert into auth.users (id, email) values
  ('22000000-0000-4000-8000-000000000001', 'owner@bakery.test'),
  ('22000000-0000-4000-8000-000000000002', 'buyer@family.test'),
  ('22000000-0000-4000-8000-000000000003', 'giftee@family.test');

-- Each check is its own statement: Postgres does not promise left-to-right evaluation inside OR.
create function pg_temp.expect(actual text, expected text, label text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception '%: expected %, got %', label, expected, actual;
  end if;
end $$;

set local role service_role;

do $$
declare
  owner_user constant uuid := '22000000-0000-4000-8000-000000000001';
  buyer_user constant uuid := '22000000-0000-4000-8000-000000000002';
  giftee_user constant uuid := '22000000-0000-4000-8000-000000000003';
  code_hash constant text := repeat('1', 64);
  shop_key constant text := repeat('2', 64);
  giftee_shop_key constant text := repeat('3', 64);
  recipient constant text := repeat('4', 64);
  started jsonb; member_uuid uuid; merchant_uuid uuid; giftee_member uuid; giftee_merchant uuid;
  result jsonb; order_uuid uuid; card_uuid uuid; i integer;
begin
  if has_schema_privilege('anon', 'hanabaranah_private', 'USAGE')
    or has_schema_privilege('authenticated', 'hanabaranah_private', 'USAGE')
    or has_table_privilege('anon', 'hanabaranah_private.redemption_email_conflicts', 'SELECT')
    or has_table_privilege('authenticated', 'hanabaranah_private.redemption_email_conflicts', 'SELECT') then
    raise exception 'The redemption identity check is exposed to a browser role';
  end if;

  -- ---------- onboarding ----------
  started := public.start_member_onboarding(owner_user, 'QA Bakery', repeat('9', 64), code_hash);
  member_uuid := (started->>'member_id')::uuid;
  merchant_uuid := (started->>'merchant_id')::uuid;
  if (select network_enabled from public.merchants where id = merchant_uuid) then
    raise exception 'Merchant joined the network before verification';
  end if;

  -- Terms and verification are refused before the email is confirmed.
  begin
    perform public.accept_member_terms(owner_user, member_uuid, 'sample-v1');
    raise exception 'Terms accepted before email confirmation';
  exception when sqlstate 'PT409' then null; end;

  -- Another user cannot confirm this member's code.
  begin
    perform public.confirm_member_email(buyer_user, member_uuid, code_hash);
    raise exception 'Another account confirmed the code';
  exception when sqlstate 'PT404' then null; end;

  -- Wrong codes count attempts; the sixth try is locked out.
  for i in 1..5 loop
    result := public.confirm_member_email(owner_user, member_uuid, repeat('0', 64));
    if result->>'status' <> 'wrong_code' then raise exception 'Wrong code accepted'; end if;
  end loop;
  begin
    perform public.confirm_member_email(owner_user, member_uuid, code_hash);
    raise exception 'Locked code still accepted';
  exception when sqlstate 'PT409' then null; end;

  -- A fresh code works.
  perform public.start_member_onboarding(owner_user, 'QA Bakery', repeat('9', 64), repeat('5', 64));
  if public.confirm_member_email(owner_user, member_uuid, repeat('5', 64))->>'status' <> 'verified' then
    raise exception 'Fresh code rejected';
  end if;

  -- Only the current terms version can be accepted.
  begin
    perform public.accept_member_terms(owner_user, member_uuid, 'sample-v0');
    raise exception 'Unknown terms version accepted';
  exception when sqlstate 'PT409' then null; end;
  perform public.accept_member_terms(owner_user, member_uuid, 'sample-v1');

  -- Live-mode identity results are refused.
  begin
    perform public.record_member_verification(owner_user, member_uuid, 'verified', 'test_idv_ok', '6789', true, shop_key);
    raise exception 'Live verification accepted';
  exception when sqlstate 'PT400' then null; end;
  result := public.record_member_verification(owner_user, member_uuid, 'verified', 'test_idv_ok', '6789', false, shop_key);
  if result->>'key_issued' <> 'true' or not public.merchant_is_eligible(merchant_uuid)
    or not (select network_enabled from public.merchants where id = merchant_uuid) then
    raise exception 'Verified owner did not activate the merchant';
  end if;

  -- The recipient also runs a shop, onboarded the same way.
  started := public.start_member_onboarding(giftee_user, 'QA Giftee Shop', repeat('8', 64), repeat('6', 64));
  giftee_member := (started->>'member_id')::uuid;
  giftee_merchant := (started->>'merchant_id')::uuid;
  perform public.confirm_member_email(giftee_user, giftee_member, repeat('6', 64));
  perform public.accept_member_terms(giftee_user, giftee_member, 'sample-v1');
  perform public.record_member_verification(giftee_user, giftee_member, 'verified', 'test_idv_ok2', '1234', false, giftee_shop_key);

  -- ---------- Stripe test-mode issuance ----------
  insert into public.hanabaranah_orders (amount_cents, gifter_id, giftee_email, giftee_hash, gifter_hash, view_hash)
    values (5000, buyer_user, 'Giftee@Family.test', recipient, repeat('a', 64), repeat('b', 64))
    returning id into order_uuid;
  perform public.attach_hanabaranah_session(order_uuid, 'cs_test_QA1');

  begin
    perform public.fulfill_hanabaranah_order('evt_QA_live', 'cs_test_QA1', 'pi_QA1', 5000, 'usd', true);
    raise exception 'Live-mode payment accepted';
  exception when sqlstate 'PT400' then null; end;
  begin
    perform public.fulfill_hanabaranah_order('evt_QA_wrong', 'cs_test_QA1', 'pi_QA1', 4000, 'usd', false);
    raise exception 'Mismatched amount accepted';
  exception when sqlstate 'PT409' then null; end;

  result := public.fulfill_hanabaranah_order('evt_QA_paid', 'cs_test_QA1', 'pi_QA1', 5000, 'usd', false);
  card_uuid := (result->>'card_id')::uuid;
  if result->>'status' <> 'ok' then raise exception 'Issuance failed'; end if;
  -- Webhook replay and a second event for the same session both issue nothing new.
  perform pg_temp.expect(public.fulfill_hanabaranah_order('evt_QA_paid', 'cs_test_QA1', 'pi_QA1', 5000, 'usd', false)->>'status', 'duplicate', 'replayed event');
  perform pg_temp.expect(public.fulfill_hanabaranah_order('evt_QA_paid_again', 'cs_test_QA1', 'pi_QA1', 5000, 'usd', false)->>'status', 'duplicate', 'second event, same session');
  perform pg_temp.expect((select count(*) from public.gift_cards where test_reference = 'test_cs_test_QA1')::text, '1', 'cards issued');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_uuid)::text, '5000', 'balance after replay');

  -- ---------- cash-out rules ----------
  -- Self-cash-out by email: the recipient's own shop is refused.
  begin
    perform public.redeem_card(recipient, giftee_shop_key, 500, 'self-by-email');
    raise exception 'Self cash-out by email succeeded';
  exception when sqlstate 'PT403' then null; end;

  -- A self-service merchant that has not finished onboarding is refused.
  started := public.start_member_onboarding(buyer_user, 'QA Unfinished', repeat('7', 64), repeat('c', 64));
  update public.merchants set network_enabled = true, redeem_key_hash = repeat('d', 64)
    where id = (started->>'merchant_id')::uuid;
  begin
    perform public.redeem_card(recipient, repeat('d', 64), 500, 'not-onboarded');
    raise exception 'Unfinished merchant cashed out';
  exception when sqlstate 'PT403' then null; end;

  -- Double tap: one cash-out, one simulated payout.
  result := public.redeem_card(recipient, shop_key, 2000, 'tap');
  perform pg_temp.expect(result->>'status', 'ok', 'first tap');
  perform pg_temp.expect(result->>'balance_after', '3000', 'balance after first tap');
  perform pg_temp.expect(public.redeem_card(recipient, shop_key, 2000, 'tap')->>'status', 'duplicate', 'second tap');
  perform pg_temp.expect((select count(*) from public.payouts p join public.ledger l on l.id = p.redemption_id where l.card_id = card_uuid)::text, '1', 'simulated payouts');

  -- ---------- refunds after a partial cash-out ----------
  if (public.hanabaranah_refund_quote('pi_QA1')->>'refundable_cents')::int <> 3000 then
    raise exception 'Refund quote is not the unspent balance';
  end if;
  -- A dashboard refund larger than what is available is not applied.
  result := public.record_hanabaranah_refund_event('evt_QA_refund_big', 100, 're_QA_big', 'pi_QA1', 5000, 'succeeded', null, false);
  if result->>'status' <> 'rejected_exceeds_available'
    or (select balance_cents from public.gift_cards where id = card_uuid) <> 3000 then
    raise exception 'Refund larger than the unspent balance was applied';
  end if;
  -- Reserve, then settle once; replays and a second event change nothing.
  result := public.reserve_hanabaranah_refund('pi_QA1', null, 'qa-refund-1');
  perform public.attach_hanabaranah_refund((result->>'reservation_id')::uuid, 're_QA_ok');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_QA_refund', 101, 're_QA_ok', 'pi_QA1', 3000, 'succeeded', null, false)->>'status', 'settled', 'refund settles');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_QA_refund', 101, 're_QA_ok', 'pi_QA1', 3000, 'succeeded', null, false)->>'status', 'duplicate', 'refund event replay');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_QA_refund_retry', 102, 're_QA_ok', 'pi_QA1', 3000, 'succeeded', null, false)->>'status', 'already_settled', 'second refund event');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_uuid)::text, '0', 'balance after refund');
  perform pg_temp.expect((select status from public.gift_cards where id = card_uuid), 'void', 'card status after refund');

  if not public.verify_chain(card_uuid)
    or (select count(*) from public.ledger where card_id = card_uuid) <> 3 then
    raise exception 'Ledger chain is broken';
  end if;
end;
$$;

rollback;
