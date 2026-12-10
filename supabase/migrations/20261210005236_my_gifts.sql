begin;

grant update (recipient, sender, message, occasion, box_color, ribbon_color, backdrop_color)
  on public.gifts to authenticated;

create policy gifts_update_own on public.gifts
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- Order creation and draft updates serialize on the same gift row.
create function public.lock_gift_for_order()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  perform 1 from public.gifts where id = new.gift_id for no key update;
  return new;
end;
$$;

create trigger lock_gift_for_order before insert on public.orders
  for each row execute function public.lock_gift_for_order();

create function public.block_ordered_gift_edits()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if exists (select 1 from public.orders where gift_id = old.id) then
    raise sqlstate 'PT409' using message = 'Checkout has started. This gift can no longer be edited.';
  end if;
  return new;
end;
$$;

create trigger block_ordered_gift_edits
  before update of recipient, sender, message, occasion, box_color, ribbon_color, backdrop_color
  on public.gifts for each row execute function public.block_ordered_gift_edits();

grant select (gift_id, revoked_at), update (revoked_at) on public.gift_links to authenticated;

create policy gift_links_read_own on public.gift_links
  for select to authenticated
  using (exists (
    select 1 from public.gifts
    where id = gift_id and owner_id = (select auth.uid())
  ));

create policy gift_links_revoke_own on public.gift_links
  for update to authenticated
  using (exists (
    select 1 from public.gifts
    where id = gift_id and owner_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.gifts
    where id = gift_id and owner_id = (select auth.uid())
  ));

create function public.set_gift_link_revocation()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  new.revoked_at := coalesce(old.revoked_at, statement_timestamp());
  return new;
end;
$$;

create trigger set_gift_link_revocation before update of revoked_at on public.gift_links
  for each row execute function public.set_gift_link_revocation();

revoke all on function public.lock_gift_for_order() from public, anon, authenticated;
revoke all on function public.block_ordered_gift_edits() from public, anon, authenticated;
revoke all on function public.set_gift_link_revocation() from public, anon, authenticated;

commit;
