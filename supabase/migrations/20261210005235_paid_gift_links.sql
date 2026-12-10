begin;

alter table public.gifts
  add column if not exists backdrop_color text not null default '#171a33'
    check (backdrop_color ~ '^#[0-9a-fA-F]{6}$');

create or replace function public.publish_paid_gift(p_gift uuid, p_owner uuid, p_hash text)
returns text
language plpgsql security invoker set search_path = ''
as $$
declare
  order_status text;
  link public.gift_links%rowtype;
begin
  if not exists (select 1 from public.gifts where id = p_gift and owner_id = p_owner) then
    return 'missing';
  end if;

  select status into order_status
    from public.orders where gift_id = p_gift for update;
  if order_status is distinct from 'paid' then
    return 'unpaid';
  end if;

  insert into public.gift_links (gift_id, token_hash) values (p_gift, p_hash)
    on conflict (gift_id) do nothing;

  select * into strict link from public.gift_links where gift_id = p_gift for update;
  if link.revoked_at is not null then
    return 'revoked';
  end if;
  if link.token_hash is distinct from p_hash then
    return 'hash_mismatch';
  end if;
  return 'published';
end;
$$;

create or replace function public.read_paid_gift(p_hash text)
returns table (
  recipient text, sender text, message text, occasion text,
  box_color text, ribbon_color text, backdrop_color text
)
language sql stable security invoker set search_path = ''
as $$
  select g.recipient, g.sender, g.message, g.occasion,
         g.box_color, g.ribbon_color, g.backdrop_color
    from public.gift_links l
    join public.gifts g on g.id = l.gift_id
    join public.orders o on o.gift_id = g.id
   where l.token_hash = p_hash and l.revoked_at is null and o.status = 'paid';
$$;

revoke all on function public.publish_paid_gift(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.read_paid_gift(text) from public, anon, authenticated;
grant execute on function public.publish_paid_gift(uuid, uuid, text) to service_role;
grant execute on function public.read_paid_gift(text) to service_role;

commit;
