-- Gift card core: cards, role-scoped tokens, append-only hash-chained ledger.
-- Tokens are never stored in plain text: only HMAC-SHA256 hashes (computed in the
-- edge function with a server secret) are kept here.

create extension if not exists pgcrypto with schema extensions;

create type gc_role as enum ('giftee', 'gifter', 'merchant_view');
create type gc_kind as enum ('issue', 'redeem', 'refund', 'void');

create table merchants (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  owner_id        uuid references auth.users,
  redeem_key_hash text not null unique,          -- token #5: merchant's cash-out key (hashed)
  created_at      timestamptz not null default now()
);

create table gift_cards (
  id                    uuid primary key default gen_random_uuid(),
  merchant_id           uuid not null references merchants,
  currency              text not null default 'usd',
  initial_cents         int  not null check (initial_cents > 0 and initial_cents <= 200000), -- $2,000 cap
  balance_cents         int  not null check (balance_cents >= 0),
  status                text not null default 'active' check (status in ('active', 'void')),
  gifter_id             uuid references auth.users,
  giftee_email          text,
  design_path           text,                    -- the Card Studio image in Storage
  stripe_payment_intent text unique,
  created_at            timestamptz not null default now()
  -- no expires_at on purpose: Florida bars expiration dates and post-sale fees
);

create table card_tokens (
  token_hash  text primary key,                  -- hex HMAC-SHA256(role:token)
  card_id     uuid not null references gift_cards on delete cascade,
  role        gc_role not null,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now(),
  unique (card_id, role)
);

create table ledger (
  id              bigint generated always as identity primary key,
  card_id         uuid not null references gift_cards,
  kind            gc_kind not null,
  amount_cents    int not null,                  -- +issue, -redeem
  balance_after   int not null check (balance_after >= 0),
  merchant_id     uuid references merchants,
  idempotency_key text not null unique,          -- stops double charges on retries
  prev_hash       text not null,                 -- token #1 lives here: first row = genesis
  entry_hash      text not null unique,
  created_at      timestamptz not null
);
create index on ledger (card_id, id);

-- Ledger is append-only.
create function ledger_immutable() returns trigger language plpgsql as $$
begin raise exception 'ledger is append-only'; end $$;
create trigger ledger_no_change before update or delete on ledger
  for each row execute function ledger_immutable();

-- ---------- helpers ----------
create function _ts(t timestamptz) returns text language sql immutable as $$
  select to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

create function _entry_hash(p_prev text, p_card uuid, p_kind gc_kind, p_amount int,
  p_balance int, p_merchant uuid, p_idem text, p_ts timestamptz) returns text
language sql immutable set search_path = public, extensions as $$
  select encode(digest(concat_ws('|', p_prev, p_card, p_kind, p_amount, p_balance,
    coalesce(p_merchant::text, ''), p_idem, _ts(p_ts)), 'sha256'), 'hex') $$;

create function _ledger_append(p_card uuid, p_kind gc_kind, p_amount int, p_balance int,
  p_merchant uuid, p_idem text) returns ledger
language plpgsql set search_path = public, extensions as $$
declare v_prev text; v_ts timestamptz := clock_timestamp(); v_row ledger;
begin
  select entry_hash into v_prev from ledger where card_id = p_card order by id desc limit 1;
  v_prev := coalesce(v_prev, repeat('0', 64));                  -- genesis
  insert into ledger (card_id, kind, amount_cents, balance_after, merchant_id,
                      idempotency_key, prev_hash, entry_hash, created_at)
  values (p_card, p_kind, p_amount, p_balance, p_merchant, p_idem, v_prev,
          _entry_hash(v_prev, p_card, p_kind, p_amount, p_balance, p_merchant, p_idem, v_ts), v_ts)
  returning * into v_row;
  return v_row;
end $$;

-- ---------- issue (call only after Stripe confirms payment) ----------
create function issue_card(p_merchant uuid, p_cents int, p_gifter uuid, p_giftee_email text,
  p_payment_intent text, p_design_path text,
  p_giftee_hash text, p_gifter_hash text, p_view_hash text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid; v_l ledger;
begin
  insert into gift_cards (merchant_id, initial_cents, balance_cents, gifter_id, giftee_email,
                          stripe_payment_intent, design_path)
  values (p_merchant, p_cents, p_cents, p_gifter, p_giftee_email, p_payment_intent, p_design_path)
  returning id into v_id;
  insert into card_tokens (token_hash, card_id, role) values
    (p_giftee_hash, v_id, 'giftee'), (p_gifter_hash, v_id, 'gifter'), (p_view_hash, v_id, 'merchant_view');
  v_l := _ledger_append(v_id, 'issue', p_cents, p_cents, p_merchant, 'issue:' || p_payment_intent);
  return json_build_object('card_id', v_id, 'genesis_hash', v_l.entry_hash);
end $$;

-- ---------- view (any live token; read-only) ----------
create function view_card(p_token_hash text) returns json
language sql security definer stable set search_path = public as $$
  select json_build_object('card_id', c.id, 'role', t.role, 'merchant', m.name,
    'balance_cents', c.balance_cents, 'initial_cents', c.initial_cents,
    'currency', c.currency, 'status', c.status, 'issued_at', c.created_at,
    'design_path', c.design_path)
  from card_tokens t join gift_cards c on c.id = t.card_id join merchants m on m.id = c.merchant_id
  where t.token_hash = p_token_hash and t.revoked_at is null $$;

-- ---------- redeem: needs BOTH the giftee token and the merchant key ----------
create function redeem_card(p_token_hash text, p_merchant_key_hash text, p_amount int, p_idem text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_card gift_cards; v_m merchants; v_old ledger; v_l ledger;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'invalid amount'; end if;

  select * into v_old from ledger where idempotency_key = p_idem;
  if found then
    return json_build_object('status', 'duplicate', 'balance_after', v_old.balance_after, 'entry_hash', v_old.entry_hash);
  end if;

  select * into v_m from merchants where redeem_key_hash = p_merchant_key_hash;
  if not found then raise exception 'merchant not authorized'; end if;

  select c.* into v_card from gift_cards c join card_tokens t on t.card_id = c.id
  where t.token_hash = p_token_hash and t.role = 'giftee' and t.revoked_at is null
  for update of c;                                              -- row lock: no double spend
  if not found then raise exception 'card not found'; end if;
  if v_card.merchant_id <> v_m.id then raise exception 'card not valid at this merchant'; end if;
  if v_card.status <> 'active' then raise exception 'card is not active'; end if;
  if v_card.balance_cents < p_amount then raise exception 'insufficient balance'; end if;

  update gift_cards set balance_cents = balance_cents - p_amount where id = v_card.id;
  v_l := _ledger_append(v_card.id, 'redeem', -p_amount, v_card.balance_cents - p_amount, v_m.id, p_idem);
  return json_build_object('status', 'ok', 'balance_after', v_l.balance_after,
                           'entry_hash', v_l.entry_hash, 'at', v_l.created_at);
end $$;

-- ---------- audit: recompute the chain from genesis ----------
create function verify_chain(p_card uuid) returns boolean
language plpgsql security definer stable set search_path = public, extensions as $$
declare r ledger; v_prev text := repeat('0', 64);
begin
  for r in select * from ledger where card_id = p_card order by id loop
    if r.prev_hash <> v_prev or r.entry_hash <> _entry_hash(r.prev_hash, r.card_id, r.kind,
       r.amount_cents, r.balance_after, r.merchant_id, r.idempotency_key, r.created_at) then
      return false;
    end if;
    v_prev := r.entry_hash;
  end loop;
  return true;
end $$;

-- ---------- lock it down ----------
alter table merchants   enable row level security;
alter table gift_cards  enable row level security;
alter table card_tokens enable row level security;   -- no policies: nobody but the server reads hashes
alter table ledger      enable row level security;

create policy "gifter sees own cards" on gift_cards for select to authenticated
  using (gifter_id = auth.uid());
create policy "merchant owner sees cards" on gift_cards for select to authenticated
  using (merchant_id in (select id from merchants where owner_id = auth.uid()));
create policy "merchant owner sees ledger" on ledger for select to authenticated
  using (merchant_id in (select id from merchants where owner_id = auth.uid()));
create policy "owner sees own merchant" on merchants for select to authenticated
  using (owner_id = auth.uid());

revoke execute on function issue_card, view_card, redeem_card, verify_chain,
  _ledger_append, _entry_hash from public, anon, authenticated;
grant execute on function issue_card, view_card, redeem_card, verify_chain to service_role;
