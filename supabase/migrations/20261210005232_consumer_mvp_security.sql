create table public.gifts (
id uuid primary key default gen_random_uuid(), owner_id uuid not null references auth.users(id) on delete cascade,
recipient text not null check(char_length(recipient) between 1 and 120), sender text not null check(char_length(sender) between 1 and 120), message text not null check(char_length(message)<=4000), occasion text not null default 'Surprise' check(char_length(occasion)<=80), box_color text not null check(box_color ~ '^#[0-9a-fA-F]{6}$'), ribbon_color text not null check(ribbon_color ~ '^#[0-9a-fA-F]{6}$'), created_at timestamptz not null default now());
create index gifts_owner_idx on public.gifts(owner_id);
create table public.orders (id uuid primary key default gen_random_uuid(), gift_id uuid not null unique references public.gifts(id) on delete restrict, tier text not null check(tier in ('basic','premium','deluxe')), amount integer not null, currency text not null default 'usd' check(currency='usd'), status text not null default 'pending' check(status in ('pending','paid','refunded','failed')), stripe_session_id text unique, created_at timestamptz not null default now(), check ((tier='basic' and amount=499) or (tier='premium' and amount=999) or (tier='deluxe' and amount=1499)));
create table public.gift_links (gift_id uuid primary key references public.gifts(id) on delete cascade, token_hash text not null unique check(token_hash ~ '^[0-9a-f]{64}$'), created_at timestamptz not null default now(), revoked_at timestamptz);
create table public.stripe_events (id text primary key, processed_at timestamptz not null default now());
alter table public.gifts enable row level security;
alter table public.orders enable row level security;
alter table public.gift_links enable row level security;
alter table public.stripe_events enable row level security;
revoke all on public.gifts,public.orders,public.gift_links,public.stripe_events from public,anon,authenticated;
grant select,insert on public.gifts to authenticated;
grant select on public.orders to authenticated;
grant select,insert,update,delete on public.gifts,public.orders,public.gift_links,public.stripe_events to service_role;
create policy gifts_read_own on public.gifts for select to authenticated using ((select auth.uid())=owner_id);
create policy gifts_insert_own on public.gifts for insert to authenticated with check ((select auth.uid())=owner_id);
create policy orders_read_own on public.orders for select to authenticated using (exists(select 1 from public.gifts g where g.id=gift_id and g.owner_id=(select auth.uid())));