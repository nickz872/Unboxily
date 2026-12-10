begin;

create schema hanabaranah_private;
revoke all on schema hanabaranah_private from public, anon, authenticated;
grant usage on schema hanabaranah_private to service_role;

-- The view owner can read Auth. The service role sees only pairs with a matching
-- identity. Neither Auth email addresses nor a callable lookup are exposed.
create view hanabaranah_private.redemption_email_conflicts
with (security_barrier = true) as
  select card.id as card_id, member.merchant_id
  from public.gift_cards card
  left join auth.users buyer on buyer.id = card.gifter_id
  join auth.users account on account.email is not null
    and (lower(account.email) = lower(card.giftee_email) or account.email = buyer.email)
  join public.members member on member.user_id = account.id;

revoke all on hanabaranah_private.redemption_email_conflicts from public, anon, authenticated, service_role;
grant select on hanabaranah_private.redemption_email_conflicts to service_role;

create or replace function public.check_hanabaranah_redemption() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if not public.merchant_is_eligible(new.merchant_id) then
    raise sqlstate 'PT403' using message = 'Merchant onboarding is incomplete';
  end if;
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
  ) or exists (
    select 1 from hanabaranah_private.redemption_email_conflicts conflict
    where conflict.card_id = new.card_id and conflict.merchant_id = new.merchant_id
  ) then
    raise sqlstate 'PT403' using message = 'A card holder cannot cash out at their own merchant';
  end if;
  return new;
end;
$$;

commit;
