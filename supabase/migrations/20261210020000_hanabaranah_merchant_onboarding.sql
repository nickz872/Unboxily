-- Sandbox self-service merchant onboarding for the Hanabaranah network:
-- email code -> current terms acceptance -> test-mode identity and payout verification.
-- Only hashes of codes are stored. Real identity checks and payouts stay disabled.

-- 'admin' merchants are provisioned and vetted by the test administrator.
-- 'self_service' merchants joined through the onboarding flow and must stay eligible.
alter table public.merchants
  add column onboarding text not null default 'admin' check (onboarding in ('admin', 'self_service'));

alter table public.members
  add column identity_ref text check (identity_ref is null or identity_ref ~ '^test_[A-Za-z0-9_-]{1,90}$'),
  add column payout_last4 text check (payout_last4 is null or payout_last4 ~ '^[0-9]{4}$'),
  add column verified_at timestamptz;

-- One owner per merchant; staff join later.
create unique index members_one_owner on public.members (merchant_id) where role = 'owner';

create function public.current_terms_version() returns uuid
language sql stable security invoker set search_path = ''
as $$
  select id from public.terms_versions where effective_at <= now() order by effective_at desc, version desc limit 1;
$$;

-- Sample terms for the sandbox. Replace with the reviewed text before launch.
insert into public.terms_versions (version, document_hash, effective_at)
values ('sample-v1', encode(extensions.digest('Hanabaranah Network merchant terms, sample v1. Not legal terms.', 'sha256'), 'hex'),
        '2026-12-01T00:00:00Z');

-- Step 1: a signed-in user starts joining. Creates the merchant (not yet network-enabled)
-- and its owner membership on first call, then issues a fresh email code.
create function public.start_member_onboarding(
  p_user uuid, p_business_name text, p_placeholder_key_hash text, p_code_hash text
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  member public.members;
  merchant_uuid uuid;
  recent integer;
begin
  if p_user is null or p_business_name is null or length(btrim(p_business_name)) not between 1 and 120
    or p_placeholder_key_hash !~ '^[0-9a-f]{64}$' or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT400' using message = 'Invalid onboarding details';
  end if;

  select * into member from public.members
    where user_id = p_user and role = 'owner' order by created_at limit 1;
  if not found then
    insert into public.merchants (name, network_enabled, redeem_key_hash, owner_id, onboarding)
      values (btrim(p_business_name), false, p_placeholder_key_hash, p_user, 'self_service')
      returning id into merchant_uuid;
    insert into public.members (merchant_id, user_id, role)
      values (merchant_uuid, p_user, 'owner') returning * into member;
  end if;

  select count(*) into recent from public.email_verifications
    where member_id = member.id and created_at > now() - interval '1 hour';
  if recent >= 5 then
    raise sqlstate 'PT409' using message = 'Too many codes requested. Try again in an hour';
  end if;

  -- A new code replaces any earlier one that is still open.
  update public.email_verifications set consumed_at = now()
    where member_id = member.id and consumed_at is null and expires_at > now();
  insert into public.email_verifications (member_id, code_hash, expires_at)
    values (member.id, p_code_hash, now() + interval '10 minutes');

  return json_build_object('member_id', member.id, 'merchant_id', member.merchant_id,
    'email_verified', member.email_verified_at is not null, 'expires_in_seconds', 600);
exception when foreign_key_violation then
  raise sqlstate 'PT404' using message = 'Account not found';
end;
$$;

-- Step 2: confirm the code. A wrong code counts an attempt and is reported, not raised,
-- so the attempt counter is kept. Five wrong tries lock the code.
create function public.confirm_member_email(p_user uuid, p_member uuid, p_code_hash text) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  code public.email_verifications;
begin
  if not exists (select 1 from public.members where id = p_member and user_id = p_user) then
    raise sqlstate 'PT404' using message = 'Membership not found';
  end if;
  select * into code from public.email_verifications
    where member_id = p_member and consumed_at is null and expires_at > now()
    order by created_at desc limit 1 for update;
  if not found then
    raise sqlstate 'PT404' using message = 'No active code. Request a new one';
  end if;
  if code.attempts >= 5 then
    raise sqlstate 'PT409' using message = 'Too many wrong codes. Request a new one';
  end if;
  if code.code_hash <> p_code_hash then
    update public.email_verifications set attempts = attempts + 1 where id = code.id;
    return json_build_object('status', 'wrong_code', 'attempts_left', 4 - code.attempts);
  end if;
  update public.email_verifications set consumed_at = now() where id = code.id;
  update public.members set email_verified_at = coalesce(email_verified_at, now()) where id = p_member;
  return json_build_object('status', 'verified');
end;
$$;

-- Step 3: accept the terms version that is currently in effect.
create function public.accept_member_terms(p_user uuid, p_member uuid, p_version text) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  current_id uuid := public.current_terms_version();
  chosen public.terms_versions;
begin
  if not exists (select 1 from public.members where id = p_member and user_id = p_user) then
    raise sqlstate 'PT404' using message = 'Membership not found';
  end if;
  if not exists (select 1 from public.members where id = p_member and email_verified_at is not null) then
    raise sqlstate 'PT409' using message = 'Confirm the email address first';
  end if;
  select * into chosen from public.terms_versions where version = p_version;
  if not found or chosen.id is distinct from current_id then
    raise sqlstate 'PT409' using message = 'Accept the current terms version';
  end if;
  insert into public.terms_acceptances (member_id, terms_version_id)
    values (p_member, current_id) on conflict do nothing;
  return json_build_object('status', 'accepted', 'version', chosen.version);
end;
$$;

-- Step 4: record a TEST-MODE identity and payout verification result. Live results are refused.
-- When the owner is verified, the merchant gets its real cash-out key and joins the network.
create function public.record_member_verification(
  p_user uuid, p_member uuid, p_outcome text, p_identity_ref text, p_payout_last4 text,
  p_livemode boolean, p_redeem_key_hash text
) returns json
language plpgsql security invoker set search_path = ''
as $$
declare
  member public.members;
begin
  if p_livemode is distinct from false then
    raise sqlstate 'PT400' using message = 'Only test-mode verification results are accepted';
  end if;
  if p_outcome not in ('verified', 'rejected') or p_identity_ref !~ '^test_[A-Za-z0-9_-]{1,90}$'
    or p_payout_last4 !~ '^[0-9]{4}$' or p_redeem_key_hash !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT400' using message = 'Invalid verification result';
  end if;
  select * into member from public.members where id = p_member and user_id = p_user for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Membership not found';
  end if;
  if member.email_verified_at is null or not exists (
    select 1 from public.terms_acceptances
      where member_id = p_member and terms_version_id = public.current_terms_version()
  ) then
    raise sqlstate 'PT409' using message = 'Confirm the email and accept the current terms first';
  end if;

  update public.members set verification_status = p_outcome, identity_ref = p_identity_ref,
    payout_last4 = p_payout_last4, verified_at = case when p_outcome = 'verified' then now() end
    where id = p_member;
  insert into public.audit_log (actor_id, action, subject_id, details)
    values (p_user, 'member_verification', p_member, jsonb_build_object('outcome', p_outcome, 'test_mode', true));

  if p_outcome = 'verified' and member.role = 'owner' then
    update public.merchants set redeem_key_hash = p_redeem_key_hash, network_enabled = true
      where id = member.merchant_id;
    return json_build_object('status', 'verified', 'merchant_id', member.merchant_id, 'key_issued', true);
  end if;
  return json_build_object('status', p_outcome, 'merchant_id', member.merchant_id, 'key_issued', false);
end;
$$;

-- A self-service merchant may cash out only while its owner is fully onboarded
-- under the terms version currently in effect.
create function public.merchant_is_eligible(p_merchant uuid) returns boolean
language sql stable security invoker set search_path = ''
as $$
  select exists (
    select 1 from public.merchants merchant where merchant.id = p_merchant and merchant.onboarding = 'admin'
  ) or exists (
    select 1 from public.members member
      join public.terms_acceptances accepted on accepted.member_id = member.id
      where member.merchant_id = p_merchant and member.role = 'owner'
        and member.email_verified_at is not null and member.verification_status = 'verified'
        and accepted.terms_version_id = public.current_terms_version()
  );
$$;

-- Server-side rules for every cash-out: eligibility, then self-cash-out by account or email.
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
        or exists (
          select 1 from public.members member
            join auth.users account on account.id = member.user_id
            where member.merchant_id = merchant.id and account.email is not null and (
              lower(account.email) = lower(card.giftee_email)
              or account.email = (select gifter.email from auth.users gifter where gifter.id = card.gifter_id)
            )
        )
      )
  ) then
    raise sqlstate 'PT403' using message = 'A card holder cannot cash out at their own merchant';
  end if;
  return new;
end;
$$;

-- Every cash-out queues a simulated payout. No money moves.
create function public.queue_simulated_payout() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  insert into public.payouts (redemption_id) values (new.id);
  return new;
end;
$$;
create trigger hanabaranah_simulated_payout after insert on public.ledger
  for each row when (new.kind = 'redeem')
  execute function public.queue_simulated_payout();

revoke execute on function public.current_terms_version(), public.merchant_is_eligible(uuid),
  public.start_member_onboarding(uuid, text, text, text), public.confirm_member_email(uuid, uuid, text),
  public.accept_member_terms(uuid, uuid, text),
  public.record_member_verification(uuid, uuid, text, text, text, boolean, text),
  public.queue_simulated_payout()
  from public, anon, authenticated;
grant execute on function public.current_terms_version(), public.merchant_is_eligible(uuid),
  public.start_member_onboarding(uuid, text, text, text), public.confirm_member_email(uuid, uuid, text),
  public.accept_member_terms(uuid, uuid, text),
  public.record_member_verification(uuid, uuid, text, text, text, boolean, text),
  public.queue_simulated_payout()
  to service_role;
