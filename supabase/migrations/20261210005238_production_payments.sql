begin;

alter table public.orders add column livemode boolean not null default false;
alter table public.orders drop constraint orders_status_check;
alter table public.orders add constraint orders_status_check
  check (status in ('pending', 'paid', 'refunded', 'failed', 'disputed'));

create function public.reconcile_gift_payment(
  p_event text, p_order uuid, p_session text, p_amount integer,
  p_currency text, p_livemode boolean, p_status text
)
returns boolean language plpgsql security invoker set search_path = ''
as $$
declare
  previous_status text;
begin
  if p_status is null or p_status not in ('paid', 'refunded', 'disputed', 'failed') then
    raise exception 'Invalid payment state';
  end if;

  select status into strict previous_status from public.orders
    where id = p_order and stripe_session_id = p_session and amount = p_amount
      and currency = p_currency and livemode = p_livemode
    for update;

  insert into public.stripe_events (id) values (p_event) on conflict do nothing;
  if not found then
    return true;
  end if;

  update public.orders
    set status = case
      when previous_status = 'refunded' or p_status = 'refunded' then 'refunded'
      when previous_status = 'disputed' or p_status = 'disputed' then 'disputed'
      when previous_status = 'paid' or p_status = 'paid' then 'paid'
      else 'failed'
    end
    where id = p_order;

  return true;
end;
$$;

create function public.publish_paid_gift(p_gift uuid, p_owner uuid, p_hash text, p_livemode boolean)
returns text language plpgsql security invoker set search_path = ''
as $$
begin
  if not exists (select 1 from public.gifts where id = p_gift and owner_id = p_owner) then
    return 'missing';
  end if;
  if not exists (select 1 from public.orders where gift_id = p_gift and livemode = p_livemode) then
    return 'unpaid';
  end if;
  return public.publish_paid_gift(p_gift, p_owner, p_hash);
end;
$$;

create function public.read_paid_gift(p_hash text, p_livemode boolean)
returns table (
  recipient text, sender text, message text, occasion text,
  box_color text, ribbon_color text, backdrop_color text
)
language sql stable security invoker set search_path = ''
as $$
  select gift.*
  from public.read_paid_gift(p_hash) gift
  where exists (
    select 1 from public.gift_links link
    join public.orders o on o.gift_id = link.gift_id
    where link.token_hash = p_hash and o.livemode = p_livemode
  );
$$;

revoke all on function public.reconcile_gift_payment(text, uuid, text, integer, text, boolean, text) from public, anon, authenticated;
revoke all on function public.publish_paid_gift(uuid, uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.read_paid_gift(text, boolean) from public, anon, authenticated;
grant execute on function public.reconcile_gift_payment(text, uuid, text, integer, text, boolean, text) to service_role;
grant execute on function public.publish_paid_gift(uuid, uuid, text, boolean) to service_role;
grant execute on function public.read_paid_gift(text, boolean) to service_role;

commit;
