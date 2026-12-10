#!/usr/bin/env bash
# TEST MODE ONLY. Concurrency regression: refund reservations racing cash-outs.
# Uses real concurrent Postgres sessions on a DISPOSABLE, migrated database (data is committed).
# Stripe is mocked: refund outcomes are fed as webhook payload fields.
# Usage: PSQL="psql -h /tmp -p 5544 -U postgres -d hana" ./hanabaranah-refund-race.sh
set -euo pipefail
: "${PSQL:?Set PSQL to a psql command for a disposable database}"
Q() { $PSQL -X -At -v ON_ERROR_STOP=1 -c "set role service_role; $1" | tail -n 1; }
fail() { echo "FAIL: $*" >&2; exit 1; }
SHOP=$(printf '6%.0s' $(seq 64))

# ---------- committed fixtures: one network merchant and three paid $50 cards ----------
Q "insert into public.merchants (name, network_enabled, redeem_key_hash) values ('Race shop', true, '$SHOP');" >/dev/null
for n in 1 2 3; do
  Q "insert into public.hanabaranah_orders (amount_cents, giftee_hash, gifter_hash, view_hash)
     values (5000, repeat('${n}a', 32), repeat('${n}b', 32), repeat('${n}c', 32));" >/dev/null
  Q "select public.attach_hanabaranah_session(id, 'cs_test_R$n') from public.hanabaranah_orders where giftee_hash = repeat('${n}a', 32);" >/dev/null
  Q "select public.fulfill_hanabaranah_order('evt_R${n}_paid', 'cs_test_R$n', 'pi_R$n', 5000, 'usd', false);" >/dev/null
done
card() { Q "select card_id from public.hanabaranah_orders where stripe_payment_intent = 'pi_R$1';"; }
field() { Q "select $2 from public.gift_cards where id = '$(card "$1")';"; }

# ---------- Race 1: refund reserves first and holds the card lock; a cash-out arrives mid-way ----------
( $PSQL -X -At -v ON_ERROR_STOP=1 -c "begin; set local role service_role;
    select public.reserve_hanabaranah_refund('pi_R1', null, 'race-1'); select pg_sleep(2); commit;" > /tmp/race1_refund.out ) &
sleep 0.5
if $PSQL -X -At -v ON_ERROR_STOP=1 -c "set role service_role;
    select public.redeem_card(repeat('1a', 32), '$SHOP', 1000, 'race-1-spend');" > /tmp/race1_spend.out 2>&1; then
  fail "Race 1: cash-out spent money that a concurrent refund had reserved"
fi
wait
grep -q "insufficient available balance" /tmp/race1_spend.out || fail "Race 1: unexpected error: $(cat /tmp/race1_spend.out)"
grep -q '"amount_cents" : 5000' /tmp/race1_refund.out || fail "Race 1: reservation was not the full balance"
[ "$(field 1 balance_cents)" = 5000 ] && [ "$(field 1 reserved_cents)" = 5000 ] || fail "Race 1: balance or hold wrong"
echo "PASS race 1: cash-out waited for the refund's lock, then was refused (balance 5000, reserved 5000)"

# ---------- Race 2: a cash-out holds the lock first; the refund then reserves only what is left ----------
( $PSQL -X -At -v ON_ERROR_STOP=1 -c "begin; set local role service_role;
    select public.redeem_card(repeat('2a', 32), '$SHOP', 2000, 'race-2-spend'); select pg_sleep(2); commit;" > /tmp/race2_spend.out ) &
sleep 0.5
R2=$(Q "select public.reserve_hanabaranah_refund('pi_R2', null, 'race-2');")
wait
echo "$R2" | grep -q '"amount_cents" : 3000' || fail "Race 2: refund reserved spent money: $R2"
echo "PASS race 2: refund waited for the cash-out, then reserved only the unspent 3000"

# ---------- Race 3: ten simultaneous $6 cash-outs and one full refund on the same card ----------
pids=()
for i in $(seq 1 10); do
  ( $PSQL -X -At -c "set role service_role; select public.redeem_card(repeat('3a', 32), '$SHOP', 600, 'storm-$i');" >/dev/null 2>&1 || true ) &
  pids+=($!)
done
( $PSQL -X -At -c "set role service_role; select public.reserve_hanabaranah_refund('pi_R3', null, 'race-3');" > /tmp/race3_refund.out 2>&1 || true ) &
pids+=($!)
wait "${pids[@]}"
B3=$(field 3 balance_cents); H3=$(field 3 reserved_cents)
SPENT=$(Q "select coalesce(-sum(amount_cents), 0) from public.ledger where card_id = '$(card 3)' and kind = 'redeem';")
[ "$B3" -ge 0 ] && [ "$H3" -le "$B3" ] && [ $((SPENT + H3)) -le 5000 ] && [ $((5000 - SPENT)) -eq "$B3" ] \
  || fail "Race 3: invariant broken (balance $B3, reserved $H3, spent $SPENT)"
echo "PASS race 3: spent $SPENT + reserved $H3 <= 5000, balance $B3 consistent"

# ---------- settle the races through mocked Stripe events, then verify the chains ----------
for n in 1 2 3; do
  RES=$(Q "select id from public.hanabaranah_refund_reservations where request_key = 'race-$n';")
  [ -n "$RES" ] || continue
  AMT=$(Q "select amount_cents from public.hanabaranah_refund_reservations where id = '$RES';")
  Q "select public.attach_hanabaranah_refund('$RES', 're_R$n');" >/dev/null
  OUT=$(Q "select public.record_hanabaranah_refund_event('evt_R${n}_refund', 100, 're_R$n', 'pi_R$n', $AMT, 'succeeded', '$RES', false)->>'status';")
  [ "$OUT" = settled ] || fail "Settlement $n returned $OUT"
  [ "$(field $n reserved_cents)" = 0 ] || fail "Card $n still has a hold after settlement"
  [ "$(Q "select public.verify_chain('$(card $n)');")" = t ] || fail "verify_chain failed for card $n"
done
echo "PASS settlement: every reservation settled once; verify_chain true on all three cards"
