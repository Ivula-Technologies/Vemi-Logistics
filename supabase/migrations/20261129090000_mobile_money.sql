-- Mobile money for Uganda, Tanzania and Rwanda (MTN MoMo, Airtel Money, Vodacom M-Pesa, Mixx by Yas, Halotel)
-- through one aggregator, pawaPay. Trip prices and the ledger stay in whole Kenya shillings: a mobile money
-- payment records the KES it settles plus the local amount and currency actually collected, at a rate ops set.
-- Carriers and wallet cash-outs can be paid out to Ugandan, Tanzanian and Rwandan numbers the same way.

-- ---------------------------------------------------------------------------------------------
-- Phone numbers: Kenya plus the three mobile money countries, always with the country code and no plus
-- ---------------------------------------------------------------------------------------------

create function private.mobile_money_phone_ok(p text) returns boolean language sql immutable set search_path = public as $$
  select coalesce(p ~ '^(254[17][0-9]{8}|256[37][0-9]{8}|255[67][0-9]{8}|2507[2389][0-9]{7})$', false)
$$;

-- The currency a non-Kenyan mobile money number is paid in; null for Kenyan numbers (those use M-Pesa).
create function private.momo_currency(p text) returns text language sql immutable set search_path = public as $$
  select case when p ~ '^256' then 'UGX' when p ~ '^255' then 'TZS' when p ~ '^250' then 'RWF' end
$$;

alter table public.carrier_private drop constraint carrier_private_payout_phone_check;
alter table public.carrier_private
  add constraint carrier_private_payout_phone_check check (payout_phone is null or private.mobile_money_phone_ok(payout_phone));

alter table public.refunds drop constraint refunds_phone_check;
alter table public.refunds add constraint refunds_phone_check check (private.mobile_money_phone_ok(phone));

-- ---------------------------------------------------------------------------------------------
-- Rates and limits (ops edit them in Admin > Settings)
-- ---------------------------------------------------------------------------------------------

alter table public.platform_settings
  add column ugx_per_kes numeric(10, 4) not null default 28.00 check (ugx_per_kes > 0),
  add column tzs_per_kes numeric(10, 4) not null default 19.00 check (tzs_per_kes > 0),
  add column rwf_per_kes numeric(10, 4) not null default 11.00 check (rwf_per_kes > 0),
  -- Below the smallest per-transaction cap of the networks (about UGX 5M, TZS 5M, RWF 2M).
  add column momo_max_kes integer not null default 150000 check (momo_max_kes > 0);

create function private.local_per_kes(p_currency text) returns numeric language sql stable security definer set search_path = public as $$
  select case p_currency when 'UGX' then ugx_per_kes when 'TZS' then tzs_per_kes when 'RWF' then rwf_per_kes end from public.platform_settings
$$;

-- ---------------------------------------------------------------------------------------------
-- Collections: a mobile money payment towards a trip (or a tip)
-- ---------------------------------------------------------------------------------------------

alter table public.payments drop constraint payments_method_check;
alter table public.payments
  add constraint payments_method_check check (method in ('mpesa', 'bank', 'paypal', 'wallet', 'momo')),
  add column currency text check (currency in ('UGX', 'TZS', 'RWF')),
  add column local_amount integer check (local_amount > 0),
  add column momo_deposit_id uuid unique,
  add column momo_provider text check (char_length(momo_provider) <= 40),
  add constraint payments_momo_check check (method <> 'momo' or (currency is not null and local_amount is not null and momo_deposit_id is not null));

grant select (currency, local_amount) on public.payments to authenticated;

-- Server (after pawaPay itself says COMPLETED): record the payment once. The collected local amount must cover
-- what was asked; otherwise the payment is marked failed for ops to look at, and the trip is not touched.
create function public.apply_momo_payment(p_deposit_id uuid, p_local integer, p_receipt text, p_raw jsonb) returns public.trips
language plpgsql security definer set search_path = public as $$
declare
  p public.payments;
  t public.trips;
begin
  select * into p from public.payments where momo_deposit_id = p_deposit_id for update;
  if not found then return null; end if;
  if p.status <> 'pending' then
    select * into t from public.trips where id = p.trip_id;
    return t;
  end if;
  if p_local is null or p_local < p.local_amount then
    update public.payments set status = 'failed', raw = p_raw,
      result_description = format('Received %s %s, expected %s %s. Vemi will contact you.', p.currency, coalesce(p_local, 0), p.currency, p.local_amount)
    where id = p.id;
    return null;
  end if;
  update public.payments set status = 'paid', receipt = nullif(left(p_receipt, 60), ''), raw = p_raw, paid_at = now(), result_description = null where id = p.id;
  if p.purpose = 'tip' then
    return private.apply_tip(p.trip_id, p.amount, 'mobile money ' || p.currency || ' ' || to_char(p.local_amount, 'FM999,999,999'));
  end if;
  return private.apply_payment(p.trip_id, p.amount, 'mobile money ' || p.currency || ' ' || to_char(p.local_amount, 'FM999,999,999'));
end $$;

create function public.fail_momo_payment(p_deposit_id uuid, p_description text, p_raw jsonb) returns void
language sql security definer set search_path = public as $$
  update public.payments set status = 'failed', result_description = left(coalesce(p_description, 'Payment not completed.'), 300), raw = coalesce(p_raw, raw)
  where momo_deposit_id = p_deposit_id and status = 'pending'
$$;

-- Fix: a repeated PayPal return (already paid) raised "subquery must return only one column" instead of
-- returning the trip.
create or replace function public.apply_paypal_payment(p_order_id text, p_capture_id text, p_usd numeric, p_raw jsonb) returns public.trips
language plpgsql security definer set search_path = public as $$
declare
  p public.payments;
  t public.trips;
begin
  update public.payments set status = 'paid', receipt = p_capture_id, raw = p_raw, paid_at = now(), usd_amount = coalesce(p_usd, usd_amount)
  where paypal_order_id = p_order_id and status = 'pending' returning * into p;
  if not found then
    select t2.* into t from public.trips t2 join public.payments p2 on p2.trip_id = t2.id where p2.paypal_order_id = p_order_id;
    return t;
  end if;
  return private.apply_payment(p.trip_id, p.amount, 'PayPal ' || p_capture_id);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Payouts and cash-outs to mobile money. They share the B2C queue: "sending" with our payout id in
-- b2c_conversation_id, then b2c_result() marks them paid or puts them back in the queue.
-- ---------------------------------------------------------------------------------------------

-- sending_since: the 15-minute check only asks pawaPay about payouts sent a while ago, never one that ops are
-- sending right now (pawaPay would not know it yet, and putting it back in the queue could pay it twice).
alter table public.payouts
  add column currency text check (currency in ('UGX', 'TZS', 'RWF')),
  add column local_amount integer check (local_amount > 0),
  add column sending_since timestamptz;
alter table public.refunds
  add column currency text check (currency in ('UGX', 'TZS', 'RWF')),
  add column local_amount integer check (local_amount > 0),
  add column sending_since timestamptz;
grant select (currency, local_amount) on public.refunds to authenticated;

-- M-Pesa B2C only ever pays Kenyan numbers.
create or replace function public.b2c_sending(p_kind text, p_id uuid, p_conversation text) returns boolean language plpgsql security definer set search_path = public as $$
begin
  if p_kind = 'payout' then
    update public.payouts set status = 'sending', b2c_conversation_id = p_conversation, b2c_error = null, currency = null, local_amount = null, sending_since = now()
    where id = p_id and status = 'queued' and phone ~ '^254';
  else
    update public.refunds set status = 'sending', b2c_conversation_id = p_conversation, b2c_error = null, currency = null, local_amount = null, sending_since = now()
    where id = p_id and status = 'queued' and phone ~ '^254';
  end if;
  return found;
end $$;

-- Server: claims a queued payout or cash-out to a Ugandan, Tanzanian or Rwandan number and fixes the local amount
-- at today's rate, rounded down. Returns the currency and amount to send, or null if it was not claimable.
create function public.momo_sending(p_kind text, p_id uuid, p_payout_id uuid) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_phone text;
  v_amount integer;
  v_currency text;
  v_local integer;
begin
  if p_kind = 'payout' then
    select phone, amount into v_phone, v_amount from public.payouts where id = p_id and status = 'queued' for update;
  else
    select phone, amount into v_phone, v_amount from public.refunds where id = p_id and status = 'queued' for update;
  end if;
  if not found then return null; end if;
  v_currency := private.momo_currency(v_phone);
  if v_currency is null or not private.mobile_money_phone_ok(v_phone) then return null; end if;
  v_local := floor(v_amount * private.local_per_kes(v_currency))::integer;
  if v_local <= 0 then return null; end if;
  if p_kind = 'payout' then
    update public.payouts set status = 'sending', b2c_conversation_id = p_payout_id::text, b2c_error = null, currency = v_currency, local_amount = v_local, sending_since = now() where id = p_id;
  else
    update public.refunds set status = 'sending', b2c_conversation_id = p_payout_id::text, b2c_error = null, currency = v_currency, local_amount = v_local, sending_since = now() where id = p_id;
  end if;
  return jsonb_build_object('phone', v_phone, 'currency', v_currency, 'local_amount', v_local, 'amount', v_amount);
end $$;

-- Wallet cash-outs can go to the shipper's mobile money in Uganda, Tanzania or Rwanda too.
create or replace function public.request_cashout(p_amount integer, p_phone text) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_account uuid := private.shipper_account();
  v_id uuid;
begin
  if not private.is_account_admin(v_account) then raise exception 'Only the account owner can cash out the wallet.'; end if;
  if not private.mobile_money_phone_ok(p_phone) then raise exception 'Enter a mobile money number like 0712 345 678, or +256 772 123 456 outside Kenya.'; end if;
  perform 1 from public.profiles where id = v_account for update;
  if p_amount is null or p_amount < 100 then raise exception 'The smallest cash-out is KES 100.'; end if;
  if p_amount > private.wallet_balance_of(v_account) then raise exception 'That is more than your wallet holds.'; end if;
  insert into public.refunds (account_id, amount, phone, requested_by) values (v_account, p_amount, p_phone, auth.uid()) returning id into v_id;
  perform private.add_wallet(v_account, -p_amount, 'cashout', 'Cash-out to ' || case when p_phone ~ '^254' then 'M-Pesa ' else 'mobile money +' end || p_phone);
  return v_id;
end $$;

create or replace function public.admin_update_settings(p jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  if not private.is_admin() then raise exception 'Admins only.'; end if;
  update public.platform_settings set
    commission_bps = coalesce((p ->> 'commission_bps')::integer, commission_bps),
    founding_commission_bps = coalesce((p ->> 'founding_commission_bps')::integer, founding_commission_bps),
    auto_confirm_hours = coalesce((p ->> 'auto_confirm_hours')::integer, auto_confirm_hours),
    mpesa_max_kes = coalesce((p ->> 'mpesa_max_kes')::integer, mpesa_max_kes),
    urgent_surcharge_bps = coalesce((p ->> 'urgent_surcharge_bps')::integer, urgent_surcharge_bps),
    busy_lane_max_bps = coalesce((p ->> 'busy_lane_max_bps')::integer, busy_lane_max_bps),
    stop_fee_kes = coalesce((p ->> 'stop_fee_kes')::integer, stop_fee_kes),
    free_waiting_hours = coalesce((p ->> 'free_waiting_hours')::integer, free_waiting_hours),
    waiting_kes_per_hour = coalesce((p ->> 'waiting_kes_per_hour')::integer, waiting_kes_per_hour),
    cancel_fee_bps = coalesce((p ->> 'cancel_fee_bps')::integer, cancel_fee_bps),
    cancel_fee_min_kes = coalesce((p ->> 'cancel_fee_min_kes')::integer, cancel_fee_min_kes),
    insurance_bps = coalesce((p ->> 'insurance_bps')::integer, insurance_bps),
    insurance_min_kes = coalesce((p ->> 'insurance_min_kes')::integer, insurance_min_kes),
    fuel_advance_max_bps = coalesce((p ->> 'fuel_advance_max_bps')::integer, fuel_advance_max_bps),
    fuel_advance_fee_bps = coalesce((p ->> 'fuel_advance_fee_bps')::integer, fuel_advance_fee_bps),
    referral_reward_kes = coalesce((p ->> 'referral_reward_kes')::integer, referral_reward_kes),
    referee_credit_kes = coalesce((p ->> 'referee_credit_kes')::integer, referee_credit_kes),
    usd_rate = coalesce((p ->> 'usd_rate')::numeric, usd_rate),
    ugx_per_kes = coalesce((p ->> 'ugx_per_kes')::numeric, ugx_per_kes),
    tzs_per_kes = coalesce((p ->> 'tzs_per_kes')::numeric, tzs_per_kes),
    rwf_per_kes = coalesce((p ->> 'rwf_per_kes')::numeric, rwf_per_kes),
    momo_max_kes = coalesce((p ->> 'momo_max_kes')::integer, momo_max_kes);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Access: only the server records mobile money results
-- ---------------------------------------------------------------------------------------------

revoke all on function private.mobile_money_phone_ok(text), private.momo_currency(text), private.local_per_kes(text) from public, anon, authenticated;
revoke all on function public.apply_momo_payment(uuid, integer, text, jsonb), public.fail_momo_payment(uuid, text, jsonb), public.apply_paypal_payment(text, text, numeric, jsonb),
  public.momo_sending(text, uuid, uuid), public.b2c_sending(text, uuid, text), public.request_cashout(integer, text), public.admin_update_settings(jsonb)
  from public, anon, authenticated;
-- Check constraints run as the writing user, so the phone rule must stay callable by signed-in users.
grant execute on function private.mobile_money_phone_ok(text) to authenticated;
grant execute on function public.request_cashout(integer, text), public.admin_update_settings(jsonb) to authenticated;
grant execute on function public.apply_momo_payment(uuid, integer, text, jsonb), public.fail_momo_payment(uuid, text, jsonb),
  public.apply_paypal_payment(text, text, numeric, jsonb), public.momo_sending(text, uuid, uuid), public.b2c_sending(text, uuid, text) to service_role;
