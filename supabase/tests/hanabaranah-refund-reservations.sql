-- TEST MODE ONLY. Sequential regression for refund reservations.
-- Stripe is mocked: each "event" is the payload fields a signed refund.* webhook would carry.
-- Run with psql -v ON_ERROR_STOP=1 on a disposable, migrated database. Rolls back.
begin;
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
  shop constant text := repeat('5', 64);
  card_a uuid; card_b uuid; card_c uuid; card_d uuid; card_e uuid;
  r jsonb; res uuid; ord uuid;
begin
  insert into public.merchants (name, network_enabled, redeem_key_hash) values ('QA refund shop', true, shop);

  -- Helper data: five paid test orders (A-D) and one still pending (E).
  insert into public.hanabaranah_orders (amount_cents, giftee_hash, gifter_hash, view_hash) values
    (5000, repeat('a1', 32), repeat('a2', 32), repeat('a3', 32)),
    (4000, repeat('b1', 32), repeat('b2', 32), repeat('b3', 32)),
    (3000, repeat('c1', 32), repeat('c2', 32), repeat('c3', 32)),
    (2000, repeat('d1', 32), repeat('d2', 32), repeat('d3', 32)),
    (1000, repeat('e1', 32), repeat('e2', 32), repeat('e3', 32));
  perform public.attach_hanabaranah_session(id, 'cs_test_' || upper(left(giftee_hash, 1)))
    from public.hanabaranah_orders where giftee_hash in (repeat('a1', 32), repeat('b1', 32), repeat('c1', 32), repeat('d1', 32), repeat('e1', 32));
  card_a := (public.fulfill_hanabaranah_order('evt_A_paid', 'cs_test_A', 'pi_A', 5000, 'usd', false)->>'card_id')::uuid;
  card_b := (public.fulfill_hanabaranah_order('evt_B_paid', 'cs_test_B', 'pi_B', 4000, 'usd', false)->>'card_id')::uuid;
  card_c := (public.fulfill_hanabaranah_order('evt_C_paid', 'cs_test_C', 'pi_C', 3000, 'usd', false)->>'card_id')::uuid;
  card_d := (public.fulfill_hanabaranah_order('evt_D_paid', 'cs_test_D', 'pi_D', 2000, 'usd', false)->>'card_id')::uuid;

  -- ===== A. Refund after a partial cash-out =====
  perform public.redeem_card(repeat('a1', 32), shop, 2000, 'a-spend');
  r := public.reserve_hanabaranah_refund('pi_A', 5000, 'refund-a');
  res := (r->>'reservation_id')::uuid;
  if (r->>'amount_cents')::int <> 3000 or r->>'capped' <> 'true' then
    raise exception 'A: refund was not capped at the unspent balance: %', r;
  end if;
  begin
    perform public.redeem_card(repeat('a1', 32), shop, 1, 'a-after-reserve');
    raise exception 'A: cash-out spent reserved money';
  exception when sqlstate 'PT409' then null; end;
  if (public.hanabaranah_refund_quote('pi_A')->>'refundable_cents')::int <> 0 then
    raise exception 'A: quote ignores the reservation';
  end if;
  -- Retrying the same request reuses the reservation.
  r := public.reserve_hanabaranah_refund('pi_A', 5000, 'refund-a');
  if (r->>'reservation_id')::uuid <> res or r->>'replayed' <> 'true'
    or (select reserved_cents from public.gift_cards where id = card_a) <> 3000 then
    raise exception 'A: retried request reserved twice';
  end if;
  perform public.attach_hanabaranah_refund(res, 're_A');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_A1', 10, 're_A', 'pi_A', 3000, 'pending', res, false)->>'status', 'still_reserved', 'A pending');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_A2', 20, 're_A', 'pi_A', 3000, 'succeeded', res, false)->>'status', 'settled', 'A succeeded');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_A2', 20, 're_A', 'pi_A', 3000, 'succeeded', res, false)->>'status', 'duplicate', 'A same event twice');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_A0', 5, 're_A', 'pi_A', 3000, 'pending', res, false)->>'status', 'already_settled', 'A older event late');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_a)::text, '0', 'A balance');
  perform pg_temp.expect((select reserved_cents from public.gift_cards where id = card_a)::text, '0', 'A reserved');
  perform pg_temp.expect((select status from public.gift_cards where id = card_a), 'void', 'A status');
  perform pg_temp.expect((select count(*) from public.ledger where card_id = card_a and kind = 'refund')::text, '1', 'A refund entries');
  perform pg_temp.expect(public.verify_chain(card_a)::text, 'true', 'A verify_chain');

  -- ===== B. Failed refund releases the hold =====
  r := public.reserve_hanabaranah_refund('pi_B', 1500, 'refund-b');
  res := (r->>'reservation_id')::uuid;
  perform public.attach_hanabaranah_refund(res, 're_B');
  begin
    perform public.redeem_card(repeat('b1', 32), shop, 3000, 'b-too-much');
    raise exception 'B: cash-out ignored the reservation';
  exception when sqlstate 'PT409' then null; end;
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_B1', 10, 're_B', 'pi_B', 1500, 'failed', res, false)->>'status', 'released', 'B failed');
  perform pg_temp.expect((select reserved_cents from public.gift_cards where id = card_b)::text, '0', 'B reserved');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_b)::text, '4000', 'B balance');
  perform public.redeem_card(repeat('b1', 32), shop, 3000, 'b-after-release');
  -- A late "succeeded" after a confirmed failure is flagged, never applied.
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_B2', 20, 're_B', 'pi_B', 1500, 'succeeded', res, false)->>'status', 'flagged_after_release', 'B late success');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_b)::text, '1000', 'B balance after');
  perform pg_temp.expect(exists (select 1 from public.audit_log where action = 'refund_succeeded_after_release' and subject_id = card_b)::text, 'true', 'B audit');
  perform pg_temp.expect(public.verify_chain(card_b)::text, 'true', 'B verify_chain');

  -- ===== C. Out-of-order events (webhook before the Stripe API response) =====
  r := public.reserve_hanabaranah_refund('pi_C', null, 'refund-c');
  res := (r->>'reservation_id')::uuid;
  -- The final event arrives first and is matched by reservation id from refund metadata.
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_C2', 50, 're_C', 'pi_C', 3000, 'succeeded', res, false)->>'status', 'settled', 'C final first');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_C1', 40, 're_C', 'pi_C', 3000, 'pending', res, false)->>'status', 'already_settled', 'C earlier event late');
  perform public.attach_hanabaranah_refund(res, 're_C');   -- the API response arrives last
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_C3', 60, 're_C', 'pi_C', 3000, 'canceled', res, false)->>'status', 'flagged_after_settlement', 'C cancel after settle');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_c)::text, '0', 'C balance');
  perform pg_temp.expect(public.verify_chain(card_c)::text, 'true', 'C verify_chain');

  -- ===== D. Unknown outcome keeps the hold; confirmed rejection releases it =====
  r := public.reserve_hanabaranah_refund('pi_D', 500, 'refund-d-rejected');
  if public.release_hanabaranah_refund((r->>'reservation_id')::uuid)->>'changed' <> 'true' then
    raise exception 'D: confirmed Stripe rejection did not release';
  end if;
  r := public.reserve_hanabaranah_refund('pi_D', null, 'refund-d-unknown');
  res := (r->>'reservation_id')::uuid;
  perform public.attach_hanabaranah_refund(res, 're_D');
  begin
    perform public.release_hanabaranah_refund(res);
    raise exception 'D: released while a Stripe refund exists';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.redeem_card(repeat('d1', 32), shop, 1, 'd-spend');
    raise exception 'D: spent money held for an unknown refund';
  exception when sqlstate 'PT409' then null; end;
  if (select reserved_cents from public.gift_cards where id = card_d) <> 2000 then
    raise exception 'D: hold was not kept';
  end if;

  -- ===== E. Refund event before checkout fulfillment =====
  begin
    perform public.record_hanabaranah_refund_event('evt_E1', 10, 're_E', 'pi_E', 1000, 'succeeded', null, false);
    raise exception 'E: refund applied before fulfillment';
  exception when sqlstate 'PT409' then null; end;
  if exists (select 1 from public.stripe_events where id = 'evt_E1') then
    raise exception 'E: early event was recorded, so Stripe would not retry it';
  end if;
  begin
    perform public.reserve_hanabaranah_refund('pi_E', null, 'refund-e');
    raise exception 'E: reserved before fulfillment';
  exception when sqlstate 'PT409' then null; end;
  card_e := (public.fulfill_hanabaranah_order('evt_E_paid', 'cs_test_E', 'pi_E', 1000, 'usd', false)->>'card_id')::uuid;
  -- Stripe's retry of the same event now applies once.
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_E1', 10, 're_E', 'pi_E', 1000, 'succeeded', null, false)->>'status', 'settled', 'E retry after fulfillment');
  perform pg_temp.expect(public.record_hanabaranah_refund_event('evt_E1', 10, 're_E', 'pi_E', 1000, 'succeeded', null, false)->>'status', 'duplicate', 'E duplicate');
  perform pg_temp.expect((select balance_cents from public.gift_cards where id = card_e)::text, '0', 'E balance');
  perform pg_temp.expect(public.verify_chain(card_e)::text, 'true', 'E verify_chain');

  -- Live-mode events are refused.
  begin
    perform public.record_hanabaranah_refund_event('evt_live', 1, 're_live', 'pi_B', 100, 'succeeded', null, true);
    raise exception 'Live event accepted';
  exception when sqlstate 'PT400' then null; end;
end;
$$;

rollback;
