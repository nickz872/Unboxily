-- Stripe TEST-MODE issuance and refunds for Hanabaranah network cards.
-- Reuses stripe_events so a repeated delivery changes the balance at most once.
-- Live-mode events, sessions and payment intents are refused.

create table public.hanabaranah_orders (
  id uuid primary key default gen_random_uuid(),
  amount_cents integer not null check (amount_cents between 1000 and 100000),   -- $10 to $1,000
  currency text not null default 'usd' check (currency = 'usd'),
  gifter_id uuid references auth.users(id),
  giftee_email text check (giftee_email is null or (length(giftee_email) <= 254 and giftee_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  -- Hashes of the three card codes, generated before checkout. The codes stay inert until payment.
  giftee_hash text not null unique check (giftee_hash ~ '^[0-9a-f]{64}$'),
  gifter_hash text not null unique check (gifter_hash ~ '^[0-9a-f]{64}$'),
  view_hash text not null unique check (view_hash ~ '^[0-9a-f]{64}$'),
  stripe_session_id text unique check (stripe_session_id is null or stripe_session_id ~ '^cs_test_[A-Za-z0-9_]{1,80}$'),
  stripe_payment_intent text unique check (stripe_payment_intent is null or stripe_payment_intent ~ '^pi_[A-Za-z0-9_]{1,200}$'),
  status text not null default 'pending' check (status in ('pending', 'paid')),
  card_id uuid unique references public.gift_cards(id),
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  check ((status = 'paid') = (card_id is not null))
);

alter table public.hanabaranah_orders enable row level security;
revoke all on public.hanabaranah_orders from public, anon, authenticated;
grant select (id, amount_cents, currency, status, card_id, created_at, paid_at) on public.hanabaranah_orders to authenticated;
grant select, insert, update on public.hanabaranah_orders to service_role;
create policy "gifter sees own hanabaranah orders" on public.hanabaranah_orders for select to authenticated
  using (gifter_id = (select auth.uid()));

alter table public.stripe_events
  add column hanabaranah_order_id uuid references public.hanabaranah_orders(id);

-- Link the Checkout Session created by the Edge Function to its pending order.
create function public.attach_hanabaranah_session(p_order uuid, p_session text) returns void
language plpgsql security invoker set search_path = ''
as $$
begin
  if p_session !~ '^cs_test_[A-Za-z0-9_]{1,80}$' then
    raise sqlstate 'PT400' using message = 'Only test-mode Checkout Sessions are accepted';
  end if;
  update public.hanabaranah_orders set stripe_session_id = p_session
    where id = p_order and status = 'pending' and stripe_session_id is null;
  if not found then
    raise sqlstate 'PT409' using message = 'Order already has a session or is not pending';
  end if;
end;
$$;

-- checkout.session.completed (test mode): issue the network card exactly once.
create function public.fulfill_hanabaranah_order(
  p_event text, p_session text, p_payment_intent text, p_amount integer, p_currency text, p_livemode boolean
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  ord public.hanabaranah_orders;
  prior public.stripe_events;
  card_uuid uuid;
  issuance public.ledger;
begin
  if p_livemode is distinct from false or p_event !~ '^evt_[A-Za-z0-9_]{1,180}$'
    or p_session !~ '^cs_test_[A-Za-z0-9_]{1,80}$' or p_payment_intent !~ '^pi_[A-Za-z0-9_]{1,200}$'
    or p_amount is null or p_currency is null then
    raise sqlstate 'PT400' using message = 'Invalid test-mode payment event';
  end if;

  insert into public.stripe_events (id) values (p_event) on conflict do nothing;
  if not found then
    select * into strict prior from public.stripe_events where id = p_event;
    select * into ord from public.hanabaranah_orders where id = prior.hanabaranah_order_id;
    if not found or ord.stripe_session_id <> p_session then
      raise sqlstate 'PT409' using message = 'Event already recorded with different details';
    end if;
    return json_build_object('status', 'duplicate', 'card_id', ord.card_id);
  end if;

  select * into ord from public.hanabaranah_orders where stripe_session_id = p_session for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Order not found';
  end if;
  update public.stripe_events set hanabaranah_order_id = ord.id where id = p_event;
  if ord.amount_cents <> p_amount or ord.currency <> lower(p_currency) then
    raise sqlstate 'PT409' using message = 'Payment does not match the order';
  end if;
  if ord.status = 'paid' then
    -- A different event for the same session: already issued.
    return json_build_object('status', 'duplicate', 'card_id', ord.card_id);
  end if;

  insert into public.gift_cards (merchant_id, initial_cents, balance_cents, test_reference, gifter_id, giftee_email)
    values (null, ord.amount_cents, ord.amount_cents, 'test_' || p_session, ord.gifter_id, ord.giftee_email)
    returning id into card_uuid;
  insert into public.card_tokens (token_hash, card_id, role) values
    (ord.giftee_hash, card_uuid, 'giftee'), (ord.gifter_hash, card_uuid, 'gifter'),
    (ord.view_hash, card_uuid, 'merchant_view');
  issuance := public._ledger_append(card_uuid, 'issue', ord.amount_cents, ord.amount_cents, null,
    'stripe-issue:' || p_session);
  update public.hanabaranah_orders set status = 'paid', card_id = card_uuid,
    stripe_payment_intent = p_payment_intent, paid_at = now()
    where id = ord.id;
  return json_build_object('status', 'ok', 'card_id', card_uuid, 'genesis_hash', issuance.entry_hash);
end;
$$;

-- What can still be refunded: the unspent balance of an active card.
create function public.hanabaranah_refund_quote(p_payment_intent text) returns json
language sql stable security invoker set search_path = ''
as $$
  select json_build_object('card_id', card.id, 'refundable_cents',
    case when card.status = 'active' then card.balance_cents else 0 end,
    'initial_cents', card.initial_cents)
  from public.hanabaranah_orders ord join public.gift_cards card on card.id = ord.card_id
  where ord.stripe_payment_intent = p_payment_intent and ord.status = 'paid';
$$;

-- refund.created (test mode): debit the unspent balance once. A refund larger than the
-- unspent balance is not applied; it is logged for review and reported to the caller.
create function public.apply_hanabaranah_stripe_refund(
  p_event text, p_refund text, p_payment_intent text, p_amount integer, p_livemode boolean
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  ord public.hanabaranah_orders;
  card public.gift_cards;
begin
  if p_livemode is distinct from false or p_payment_intent !~ '^pi_[A-Za-z0-9_]{1,200}$' then
    raise sqlstate 'PT400' using message = 'Invalid test refund';
  end if;
  select * into ord from public.hanabaranah_orders where stripe_payment_intent = p_payment_intent and status = 'paid';
  if not found then
    raise sqlstate 'PT404' using message = 'Paid order not found';
  end if;
  select * into strict card from public.gift_cards where id = ord.card_id;
  -- Replays are answered by the existing function from stripe_events, before any balance check.
  if not exists (select 1 from public.stripe_events where id = p_event)
    and not exists (select 1 from public.ledger where idempotency_key = 'test-refund:' || p_refund)
    and (card.status <> 'active' or p_amount > card.balance_cents) then
    insert into public.audit_log (action, subject_id, details) values ('refund_exceeds_unspent', card.id,
      jsonb_build_object('refund', p_refund, 'amount_cents', p_amount, 'unspent_cents', card.balance_cents));
    return json_build_object('status', 'rejected_exceeds_unspent', 'unspent_cents', card.balance_cents);
  end if;
  return public.apply_hanabaranah_test_refund(p_event, p_refund, card.id, p_amount, false);
end;
$$;

revoke execute on function public.attach_hanabaranah_session(uuid, text),
  public.fulfill_hanabaranah_order(text, text, text, integer, text, boolean),
  public.hanabaranah_refund_quote(text),
  public.apply_hanabaranah_stripe_refund(text, text, text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.attach_hanabaranah_session(uuid, text),
  public.fulfill_hanabaranah_order(text, text, text, integer, text, boolean),
  public.hanabaranah_refund_quote(text),
  public.apply_hanabaranah_stripe_refund(text, text, text, integer, boolean)
  to service_role;
