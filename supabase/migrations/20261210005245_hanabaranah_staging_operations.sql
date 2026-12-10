begin;

create table public.members (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants(id),
  user_id uuid not null references auth.users(id),
  role text not null check (role in ('owner', 'staff')),
  email_verified_at timestamptz,
  verification_status text not null default 'pending' check (verification_status in ('pending', 'verified', 'rejected')),
  created_at timestamptz not null default now(),
  unique (merchant_id, user_id)
);

create table public.email_verifications (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members(id),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  attempts smallint not null default 0 check (attempts between 0 and 5),
  check (expires_at > created_at and (consumed_at is null or consumed_at between created_at and expires_at))
);

create table public.terms_versions (
  id uuid primary key default gen_random_uuid(),
  version text not null unique,
  document_hash text not null check (document_hash ~ '^[0-9a-f]{64}$'),
  effective_at timestamptz not null
);

create table public.terms_acceptances (
  member_id uuid not null references public.members(id),
  terms_version_id uuid not null references public.terms_versions(id),
  accepted_at timestamptz not null default now(),
  primary key (member_id, terms_version_id)
);

create table public.payouts (
  id uuid primary key default gen_random_uuid(),
  redemption_id bigint not null unique references public.ledger(id),
  state text not null default 'simulated' check (state in ('simulated', 'cancelled')),
  created_at timestamptz not null default now()
);

create table public.disputes (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.gift_cards(id),
  test_reference text not null unique check (test_reference ~ '^test_[A-Za-z0-9_-]{1,90}$'),
  state text not null default 'open' check (state in ('open', 'won', 'lost')),
  created_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  kind text not null,
  details jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);

create table public.audit_log (
  id bigint generated always as identity primary key,
  actor_id uuid references auth.users(id),
  action text not null,
  subject_id uuid,
  details jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);

alter table public.members enable row level security;
alter table public.email_verifications enable row level security;
alter table public.terms_versions enable row level security;
alter table public.terms_acceptances enable row level security;
alter table public.payouts enable row level security;
alter table public.disputes enable row level security;
alter table public.notifications enable row level security;
alter table public.audit_log enable row level security;

revoke all on public.members, public.email_verifications, public.terms_versions, public.terms_acceptances,
  public.payouts, public.disputes, public.notifications, public.audit_log from public, anon, authenticated, service_role;
grant select, insert, update on public.members, public.email_verifications, public.payouts, public.disputes to service_role;
grant select, insert on public.terms_versions, public.terms_acceptances, public.notifications, public.audit_log to service_role;
grant usage on sequence public.audit_log_id_seq to service_role;

alter table public.gift_cards add column giftee_id uuid references auth.users(id);

create function public.check_hanabaranah_redemption() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if exists (
    select 1
      from public.gift_cards card
      join public.merchants merchant on merchant.id = new.merchant_id
      where card.id = new.card_id and (
        merchant.owner_id in (card.gifter_id, card.giftee_id)
        or exists (
          select 1 from public.members member
            where member.merchant_id = merchant.id and member.user_id in (card.gifter_id, card.giftee_id)
        )
      )
  ) then
    raise sqlstate 'PT403' using message = 'A card holder cannot cash out at their own merchant';
  end if;
  return new;
end;
$$;
revoke execute on function public.check_hanabaranah_redemption() from public, anon, authenticated;
grant execute on function public.check_hanabaranah_redemption() to service_role;
create trigger hanabaranah_no_self_cash_out before insert on public.ledger
  for each row when (new.kind = 'redeem')
  execute function public.check_hanabaranah_redemption();

create trigger hanabaranah_ledger_no_truncate before truncate on public.ledger
  for each statement execute function public.ledger_immutable();

revoke execute on function public.issue_card(uuid, int, uuid, text, text, text, text, text, text) from service_role;
revoke truncate on public.ledger from public, anon, authenticated, service_role;

alter table public.stripe_events
  add column hanabaranah_refund_ledger_id bigint references public.ledger(id);

-- Called by trusted test infrastructure after validating the event. No Stripe API
-- call or merchant payout happens here. An already redeemed amount is ineligible.
create function public.apply_hanabaranah_test_refund(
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
      if card.status <> 'active' or p_amount > card.balance_cents then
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
revoke execute on function public.apply_hanabaranah_test_refund(text, text, uuid, int, boolean) from public, anon, authenticated;
grant execute on function public.apply_hanabaranah_test_refund(text, text, uuid, int, boolean) to service_role;

create or replace function public.verify_chain(p_card uuid) returns boolean
language plpgsql stable security invoker set search_path = ''
as $$
declare
  receipt public.ledger;
  previous_hash text := repeat('0', 64);
  balance bigint := 0;
  initial integer;
  recorded_balance integer;
  first_entry boolean := true;
begin
  select initial_cents, balance_cents into initial, recorded_balance from public.gift_cards where id = p_card;
  if not found then return false; end if;
  for receipt in select * from public.ledger where card_id = p_card order by id loop
    balance := balance + receipt.amount_cents;
    if (first_entry and (receipt.kind <> 'issue' or balance <> initial))
      or (not first_entry and (receipt.kind = 'issue' or receipt.amount_cents >= 0))
      or receipt.balance_after <> balance
      or receipt.prev_hash <> previous_hash
      or receipt.entry_hash <> public._entry_hash(previous_hash, receipt.card_id, receipt.kind,
         receipt.amount_cents, receipt.balance_after, receipt.merchant_id, receipt.idempotency_key, receipt.created_at) then
      return false;
    end if;
    previous_hash := receipt.entry_hash;
    first_entry := false;
  end loop;
  return not first_entry and balance = recorded_balance;
end;
$$;

commit;
