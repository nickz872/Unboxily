-- TEST MODE ONLY. Make Stripe sandbox refunds safe against concurrent cash-outs.
--
-- Before calling Stripe, the refundable amount is reserved on the card under the card's
-- row lock. Cash-outs can only spend balance minus reservations. The reservation is:
--   settled once   when Stripe reports the refund succeeded (balance debited, one ledger entry),
--   released       when Stripe reports it failed or was canceled,
--   kept reserved  while the outcome is pending or unknown (for example a Stripe timeout).
-- Webhook deliveries are deduplicated through stripe_events. Older events never undo newer
-- ones, settled/released are final, and a refund event for an order that is not yet
-- fulfilled is rejected so Stripe retries it.

begin;

alter table public.gift_cards
  add column reserved_cents integer not null default 0,
  add constraint hanabaranah_reserved_within_balance
    check (reserved_cents >= 0 and reserved_cents <= balance_cents);

create table public.hanabaranah_refund_reservations (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.gift_cards(id),
  order_id uuid not null references public.hanabaranah_orders(id),
  amount_cents integer not null check (amount_cents > 0),
  state text not null default 'reserved' check (state in ('reserved', 'settled', 'released')),
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9_:-]{1,160}$'),
  stripe_refund_id text unique check (stripe_refund_id is null or stripe_refund_id ~ '^re_[A-Za-z0-9_]{1,180}$'),
  stripe_status text,
  last_event_created bigint,
  settled_ledger_id bigint unique references public.ledger(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((state = 'settled') = (settled_ledger_id is not null))
);
create index on public.hanabaranah_refund_reservations (card_id) where state = 'reserved';

alter table public.hanabaranah_refund_reservations enable row level security;
revoke all on public.hanabaranah_refund_reservations from public, anon, authenticated;
grant select, insert, update on public.hanabaranah_refund_reservations to service_role;

-- ---------- cash-outs spend only the unreserved balance ----------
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
    if card.status <> 'active' or card.balance_cents - card.reserved_cents < p_amount then
      raise sqlstate 'PT409' using message = 'Card is inactive or has insufficient available balance';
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

-- The older synthetic refund also leaves reserved money alone.
create or replace function public.apply_hanabaranah_test_refund(
  p_event text, p_refund text, p_card uuid, p_amount int, p_livemode boolean
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  card public.gift_cards;
  receipt public.ledger;
  receipt_key text := 'test-refund:' || p_refund;
  prior_event public.stripe_events;
  replayed boolean := false;
begin
  if p_livemode is distinct from false or p_amount is null or p_amount not between 1 and 200000
    or p_event is null or p_event !~ '^evt_[A-Za-z0-9_]{1,180}$'
    or p_refund is null or p_refund !~ '^re_[A-Za-z0-9_]{1,180}$' then
    raise sqlstate 'PT400' using message = 'Invalid test refund';
  end if;

  select * into card from public.gift_cards where id = p_card and test_reference is not null for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Test card not found';
  end if;

  insert into public.stripe_events (id) values (p_event) on conflict do nothing;
  if not found then
    select * into strict prior_event from public.stripe_events where id = p_event;
    select * into receipt from public.ledger where id = prior_event.hanabaranah_refund_ledger_id;
    if not found or receipt.idempotency_key <> receipt_key or receipt.card_id <> card.id or receipt.amount_cents <> -p_amount then
      raise sqlstate 'PT409' using message = 'Event already recorded with different details';
    end if;
    replayed := true;
  else
    select * into receipt from public.ledger where idempotency_key = receipt_key;
    if found then
      if receipt.card_id <> card.id or receipt.amount_cents <> -p_amount then
        raise sqlstate 'PT409' using message = 'Refund already recorded with different details';
      end if;
      replayed := true;
    else
      if card.status <> 'active' or p_amount > card.balance_cents - card.reserved_cents then
        raise sqlstate 'PT409' using message = 'Refund exceeds the available test balance';
      end if;
      update public.gift_cards set balance_cents = card.balance_cents - p_amount,
        status = case when card.balance_cents = p_amount then 'void' else card.status end
        where id = card.id;
      receipt := public._ledger_append(card.id, 'refund', -p_amount, card.balance_cents - p_amount, null, receipt_key);
    end if;
    update public.stripe_events set hanabaranah_refund_ledger_id = receipt.id where id = p_event;
  end if;

  return json_build_object(
    'status', case when replayed then 'duplicate' else 'ok' end,
    'balance_after', receipt.balance_after, 'entry_hash', receipt.entry_hash
  );
end;
$$;

create or replace function public.hanabaranah_refund_quote(p_payment_intent text) returns json
language sql stable security invoker set search_path = ''
as $$
  select json_build_object('card_id', card.id, 'refundable_cents',
    case when card.status = 'active' then card.balance_cents - card.reserved_cents else 0 end,
    'reserved_cents', card.reserved_cents, 'initial_cents', card.initial_cents)
  from public.hanabaranah_orders ord join public.gift_cards card on card.id = ord.card_id
  where ord.stripe_payment_intent = p_payment_intent and ord.status = 'paid';
$$;

-- ---------- internal helpers (no grants; called only by the functions below) ----------
create function hanabaranah_private.settle_refund(
  p_reservation public.hanabaranah_refund_reservations, p_amount integer, p_refund text
) returns public.hanabaranah_refund_reservations
language plpgsql security invoker set search_path = ''
as $$
declare
  card public.gift_cards;
  settle integer := least(p_amount, p_reservation.amount_cents);
  receipt public.ledger;
  result public.hanabaranah_refund_reservations;
begin
  select * into strict card from public.gift_cards where id = p_reservation.card_id for update;
  if p_amount <> p_reservation.amount_cents then
    insert into public.audit_log (action, subject_id, details) values ('refund_amount_mismatch', card.id,
      jsonb_build_object('refund', p_refund, 'reserved_cents', p_reservation.amount_cents, 'stripe_cents', p_amount));
  end if;
  update public.gift_cards set balance_cents = card.balance_cents - settle,
    reserved_cents = card.reserved_cents - p_reservation.amount_cents,
    status = case when card.balance_cents - settle = 0 then 'void' else card.status end
    where id = card.id;
  receipt := public._ledger_append(card.id, 'refund', -settle, card.balance_cents - settle, null,
    'test-refund:' || p_refund);
  update public.hanabaranah_refund_reservations set state = 'settled', settled_ledger_id = receipt.id,
    stripe_refund_id = coalesce(stripe_refund_id, p_refund), updated_at = now()
    where id = p_reservation.id returning * into result;
  return result;
end;
$$;

create function hanabaranah_private.release_refund(p_reservation public.hanabaranah_refund_reservations)
returns public.hanabaranah_refund_reservations
language plpgsql security invoker set search_path = ''
as $$
declare
  result public.hanabaranah_refund_reservations;
begin
  perform 1 from public.gift_cards where id = p_reservation.card_id for update;
  update public.gift_cards set reserved_cents = reserved_cents - p_reservation.amount_cents
    where id = p_reservation.card_id;
  update public.hanabaranah_refund_reservations set state = 'released', updated_at = now()
    where id = p_reservation.id returning * into result;
  return result;
end;
$$;

-- ---------- 1. reserve before calling Stripe ----------
-- p_requested null = everything still available. The request key makes retries reuse
-- the same reservation (and the same Stripe idempotency key).
create function public.reserve_hanabaranah_refund(
  p_payment_intent text, p_requested integer, p_request_key text
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  ord public.hanabaranah_orders;
  card public.gift_cards;
  existing public.hanabaranah_refund_reservations;
  available integer;
  amount integer;
  reservation_id uuid;
begin
  if p_payment_intent !~ '^pi_[A-Za-z0-9_]{1,200}$' or p_request_key !~ '^[A-Za-z0-9_:-]{1,160}$'
    or (p_requested is not null and p_requested < 1) then
    raise sqlstate 'PT400' using message = 'Invalid refund request';
  end if;

  select * into existing from public.hanabaranah_refund_reservations where request_key = p_request_key;
  if found then
    return json_build_object('reservation_id', existing.id, 'card_id', existing.card_id,
      'amount_cents', existing.amount_cents, 'state', existing.state, 'replayed', true);
  end if;

  select * into ord from public.hanabaranah_orders where stripe_payment_intent = p_payment_intent;
  if not found or ord.status <> 'paid' then
    raise sqlstate 'PT409' using message = 'Order is not fulfilled yet';
  end if;
  select * into strict card from public.gift_cards where id = ord.card_id for update;

  -- Re-check under the card lock: a concurrent retry with the same key may have won.
  select * into existing from public.hanabaranah_refund_reservations where request_key = p_request_key;
  if found then
    return json_build_object('reservation_id', existing.id, 'card_id', existing.card_id,
      'amount_cents', existing.amount_cents, 'state', existing.state, 'replayed', true);
  end if;

  available := case when card.status = 'active' then card.balance_cents - card.reserved_cents else 0 end;
  amount := least(coalesce(p_requested, available), available);
  if amount < 1 then
    raise sqlstate 'PT409' using message = 'Nothing left to refund';
  end if;

  update public.gift_cards set reserved_cents = reserved_cents + amount where id = card.id;
  insert into public.hanabaranah_refund_reservations (card_id, order_id, amount_cents, request_key)
    values (card.id, ord.id, amount, p_request_key) returning id into reservation_id;
  return json_build_object('reservation_id', reservation_id, 'card_id', card.id, 'amount_cents', amount,
    'state', 'reserved', 'capped', p_requested is not null and amount < p_requested, 'replayed', false);
end;
$$;

-- ---------- 2. after the Stripe API call ----------
-- Stripe answered with a refund id: remember it (the webhook may already have done so).
create function public.attach_hanabaranah_refund(p_reservation uuid, p_refund text) returns void
language plpgsql security invoker set search_path = ''
as $$
begin
  if p_refund !~ '^re_[A-Za-z0-9_]{1,180}$' then
    raise sqlstate 'PT400' using message = 'Invalid refund id';
  end if;
  update public.hanabaranah_refund_reservations set stripe_refund_id = p_refund, updated_at = now()
    where id = p_reservation and (stripe_refund_id is null or stripe_refund_id = p_refund);
  if not found then
    raise sqlstate 'PT409' using message = 'Reservation is linked to a different refund';
  end if;
end;
$$;

-- Stripe definitively rejected the request (4xx, no refund created): release the hold.
-- Network errors and 5xx are unknown outcomes and must NOT call this.
create function public.release_hanabaranah_refund(p_reservation uuid) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  reservation public.hanabaranah_refund_reservations;
begin
  select * into reservation from public.hanabaranah_refund_reservations where id = p_reservation for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Reservation not found';
  end if;
  if reservation.state <> 'reserved' then
    return json_build_object('state', reservation.state, 'changed', false);
  end if;
  if reservation.stripe_refund_id is not null then
    raise sqlstate 'PT409' using message = 'A Stripe refund exists; wait for its webhook outcome';
  end if;
  reservation := hanabaranah_private.release_refund(reservation);
  return json_build_object('state', reservation.state, 'changed', true);
end;
$$;

-- ---------- 3. webhook: refund.created / refund.updated / refund.failed ----------
create function public.record_hanabaranah_refund_event(
  p_event text, p_event_created bigint, p_refund text, p_payment_intent text, p_amount integer,
  p_status text, p_reservation uuid, p_livemode boolean
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  ord public.hanabaranah_orders;
  card public.gift_cards;
  reservation public.hanabaranah_refund_reservations;
  outcome text;
begin
  if p_livemode is distinct from false or p_event !~ '^evt_[A-Za-z0-9_]{1,180}$'
    or p_refund !~ '^re_[A-Za-z0-9_]{1,180}$' or p_payment_intent !~ '^pi_[A-Za-z0-9_]{1,200}$'
    or p_amount is null or p_amount < 1 or p_event_created is null
    or p_status not in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled') then
    raise sqlstate 'PT400' using message = 'Invalid test refund event';
  end if;

  -- A refund for an order that is not fulfilled yet: refuse without recording the event,
  -- so Stripe redelivers it after checkout fulfillment.
  select * into ord from public.hanabaranah_orders where stripe_payment_intent = p_payment_intent;
  if not found or ord.status <> 'paid' then
    raise sqlstate 'PT409' using message = 'Order is not fulfilled yet; retry later';
  end if;

  insert into public.stripe_events (id) values (p_event) on conflict do nothing;
  if not found then
    return json_build_object('status', 'duplicate');
  end if;

  select * into strict card from public.gift_cards where id = ord.card_id for update;
  select * into reservation from public.hanabaranah_refund_reservations
    where stripe_refund_id = p_refund or (p_reservation is not null and id = p_reservation)
    order by (stripe_refund_id = p_refund) desc nulls last limit 1 for update;

  if not found then
    -- No reservation: a refund made outside /refund (for example in the Stripe dashboard).
    if p_status in ('failed', 'canceled') then
      outcome := 'ignored_no_reservation';
    elsif card.status <> 'active' or p_amount > card.balance_cents - card.reserved_cents then
      insert into public.audit_log (action, subject_id, details) values ('refund_exceeds_unspent', card.id,
        jsonb_build_object('refund', p_refund, 'amount_cents', p_amount,
          'available_cents', card.balance_cents - card.reserved_cents));
      outcome := 'rejected_exceeds_available';
    else
      update public.gift_cards set reserved_cents = reserved_cents + p_amount where id = card.id;
      insert into public.hanabaranah_refund_reservations
        (card_id, order_id, amount_cents, request_key, stripe_refund_id, stripe_status, last_event_created)
        values (card.id, ord.id, p_amount, 'external:' || p_refund, p_refund, p_status, p_event_created)
        returning * into reservation;
      if p_status = 'succeeded' then
        reservation := hanabaranah_private.settle_refund(reservation, p_amount, p_refund);
        outcome := 'settled';
      else
        outcome := 'reserved';
      end if;
    end if;
    return json_build_object('status', outcome, 'reservation_id', reservation.id);
  end if;

  if reservation.card_id <> card.id then
    raise sqlstate 'PT409' using message = 'Refund belongs to a different card';
  end if;
  if reservation.stripe_refund_id is null then
    update public.hanabaranah_refund_reservations set stripe_refund_id = p_refund where id = reservation.id;
    reservation.stripe_refund_id := p_refund;
  end if;

  if reservation.state = 'settled' then
    if p_status in ('failed', 'canceled') then
      -- Never silently restore spent money: flag for a person to review.
      insert into public.audit_log (action, subject_id, details) values ('refund_failed_after_settlement', card.id,
        jsonb_build_object('refund', p_refund, 'status', p_status));
      outcome := 'flagged_after_settlement';
    else
      outcome := 'already_settled';
    end if;
  elsif reservation.state = 'released' then
    if p_status = 'succeeded' then
      insert into public.audit_log (action, subject_id, details) values ('refund_succeeded_after_release', card.id,
        jsonb_build_object('refund', p_refund, 'amount_cents', p_amount));
      outcome := 'flagged_after_release';
    else
      outcome := 'already_released';
    end if;
  elsif p_status = 'succeeded' then
    reservation := hanabaranah_private.settle_refund(reservation, p_amount, p_refund);
    outcome := 'settled';
  elsif p_status in ('failed', 'canceled') then
    reservation := hanabaranah_private.release_refund(reservation);
    outcome := 'released';
  elsif reservation.last_event_created is not null and p_event_created < reservation.last_event_created then
    outcome := 'stale_ignored';
  else
    outcome := 'still_reserved';
  end if;

  update public.hanabaranah_refund_reservations
    set stripe_status = case when p_event_created >= coalesce(last_event_created, 0) then p_status else stripe_status end,
        last_event_created = greatest(coalesce(last_event_created, 0), p_event_created),
        updated_at = now()
    where id = reservation.id;
  return json_build_object('status', outcome, 'reservation_id', reservation.id);
end;
$$;

-- Replaced by record_hanabaranah_refund_event; keep the name but refuse use.
revoke execute on function public.apply_hanabaranah_stripe_refund(text, text, text, integer, boolean) from service_role;

revoke all on function hanabaranah_private.settle_refund(public.hanabaranah_refund_reservations, integer, text),
  hanabaranah_private.release_refund(public.hanabaranah_refund_reservations) from public, anon, authenticated;
grant execute on function hanabaranah_private.settle_refund(public.hanabaranah_refund_reservations, integer, text),
  hanabaranah_private.release_refund(public.hanabaranah_refund_reservations) to service_role;

revoke execute on function public.reserve_hanabaranah_refund(text, integer, text),
  public.attach_hanabaranah_refund(uuid, text), public.release_hanabaranah_refund(uuid),
  public.record_hanabaranah_refund_event(text, bigint, text, text, integer, text, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.reserve_hanabaranah_refund(text, integer, text),
  public.attach_hanabaranah_refund(uuid, text), public.release_hanabaranah_refund(uuid),
  public.record_hanabaranah_refund_event(text, bigint, text, text, integer, text, uuid, boolean)
  to service_role;

commit;
