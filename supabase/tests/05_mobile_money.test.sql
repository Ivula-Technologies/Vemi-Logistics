-- Mobile money for Uganda, Tanzania and Rwanda: collections, payouts and cash-outs, and who may record them.
-- Runs after 01 to 04 on the same database and reuses their people (owner = shipper account, truckco = carrier).

select tests.check(not has_function_privilege('authenticated', 'public.apply_momo_payment(uuid, integer, text, jsonb)', 'execute'), 'users cannot fake a mobile money payment');
select tests.check(not has_function_privilege('authenticated', 'public.fail_momo_payment(uuid, text, jsonb)', 'execute'), 'users cannot fail someone''s mobile money payment');
select tests.check(not has_function_privilege('authenticated', 'public.momo_sending(text, uuid, uuid)', 'execute'), 'users cannot start a mobile money payout');
select tests.check(not has_function_privilege('anon', 'public.request_cashout(integer, text)', 'execute'), 'anon still cannot cash out');
select tests.check(not exists (
  select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')
), 'anon cannot run any public function');

-- Phone numbers each country actually uses.
select tests.check(private.mobile_money_phone_ok('254712345678') and private.mobile_money_phone_ok('256772123456') and private.mobile_money_phone_ok('255754123456')
  and private.mobile_money_phone_ok('250788123456'), 'Kenyan, Ugandan, Tanzanian and Rwandan numbers are accepted');
select tests.check(not private.mobile_money_phone_ok('25677212345') and not private.mobile_money_phone_ok('250712345678') and not private.mobile_money_phone_ok('+256772123456')
  and not private.mobile_money_phone_ok(null), 'short, unknown-network and plus-sign numbers are refused');
select tests.check(private.momo_currency('256772123456') = 'UGX' and private.momo_currency('255754123456') = 'TZS' and private.momo_currency('250788123456') = 'RWF'
  and private.momo_currency('254712345678') is null, 'currency follows the country code');

-- A Ugandan carrier sets a Ugandan payout number.
select tests.act_as('truckco');
update public.carrier_private set payout_phone = '256772123456' where carrier_id = auth.uid();
select tests.check((select payout_phone from public.carrier_private where carrier_id = auth.uid()) = '256772123456', 'carrier can take payouts on a Ugandan number');
select tests.expect_error('update public.carrier_private set payout_phone = ''256123'' where carrier_id = auth.uid()', 'carrier_private_payout_phone_check');

-- A shipper's trip paid by Ugandan mobile money: 2 pieces, one short (marked failed), one paid.
select tests.act_as('owner');
insert into public.loads (shipper_id, origin_id, destination_id, pickup_date, cargo_type, cargo_description, weight_tonnes, truck_type, distance_km, guide_price, price, require_codes)
values (auth.uid(), 'nairobi', 'kisumu', current_date + 4, 'general', 'Momo load', 5, 'trailer', 400, 60000, 60000, false);
select tests.act_as('truckco');
select tests.set('mtrip', public.instant_book((select id from public.loads where cargo_description = 'Momo load'))::text);
reset role;
select tests.set('mbalance', (select balance::text from public.trips where id = tests.id('mtrip')));
insert into public.payments (trip_id, shipper_id, method, amount, phone, currency, local_amount, momo_deposit_id) values
  (tests.id('mtrip'), tests.id('owner'), 'momo', tests.get('mbalance')::integer, '256772000001', 'UGX', tests.get('mbalance')::integer * 28, '00000000-0000-0000-0000-00000000aa01'),
  (tests.id('mtrip'), tests.id('owner'), 'momo', tests.get('mbalance')::integer, '256772000001', 'UGX', tests.get('mbalance')::integer * 28, '00000000-0000-0000-0000-00000000aa02');
select tests.expect_error($$insert into public.payments (trip_id, shipper_id, method, amount) values ((select id from public.trips limit 1), (select shipper_id from public.trips limit 1), 'momo', 100)$$, 'payments_momo_check');

select tests.act_as_service();
select tests.check(public.apply_momo_payment('00000000-0000-0000-0000-00000000aa01', 100, 'SHORT', '{}') is null, 'short collection does not pay the trip');
reset role;
select tests.check((select status = 'failed' and result_description like 'Received UGX 100%' from public.payments where momo_deposit_id = '00000000-0000-0000-0000-00000000aa01'), 'short collection is marked failed with the amounts');
select tests.check((select status = 'awaiting_payment' from public.trips where id = tests.id('mtrip')), 'trip still waits for payment');

select tests.act_as_service();
select public.apply_momo_payment('00000000-0000-0000-0000-00000000aa02', tests.get('mbalance')::integer * 28, 'MTN123', '{}');
select public.apply_momo_payment('00000000-0000-0000-0000-00000000aa02', tests.get('mbalance')::integer * 28, 'MTN123', '{}');  -- a repeated callback changes nothing
select public.fail_momo_payment('00000000-0000-0000-0000-00000000aa02', 'late failure', null);  -- cannot undo a paid payment
reset role;
select tests.check((select status = 'scheduled' and balance = 0 and amount_paid = tests.get('mbalance')::integer from public.trips where id = tests.id('mtrip')), 'paid once by mobile money, then dispatched');
select tests.check((select status = 'paid' and receipt = 'MTN123' from public.payments where momo_deposit_id = '00000000-0000-0000-0000-00000000aa02'), 'payment keeps the network receipt');

-- The shipper sees the local amount; the carrier never sees the payment.
select tests.act_as('owner');
select tests.check((select local_amount = tests.get('mbalance')::integer * 28 and currency = 'UGX' from public.payments where trip_id = tests.id('mtrip') and status = 'paid'), 'shipper sees what they paid in UGX');
select tests.expect_error('select momo_deposit_id from public.payments limit 1', 'permission denied');
select tests.expect_error('select raw from public.payments limit 1', 'permission denied');
select tests.act_as('truckco');
select tests.check(not exists (select 1 from public.payments where trip_id = tests.id('mtrip')), 'carrier cannot see the shipper''s payment');

-- A refreshed PayPal return page for a paid order returns the trip instead of failing.
reset role;
insert into public.payments (trip_id, shipper_id, method, amount, paypal_order_id, status) values (tests.id('mtrip'), tests.id('owner'), 'paypal', 1, 'PAYPALDONE1', 'paid');
select tests.act_as_service();
select tests.check((public.apply_paypal_payment('PAYPALDONE1', 'CAP1', 1, '{}')).id = tests.id('mtrip'), 'repeated PayPal return gives back the trip');
reset role;

-- Payouts: a Ugandan payout goes by mobile money at today's rate rounded down, never by M-Pesa B2C.
reset role;
insert into public.payouts (trip_id, carrier_id, amount, phone, kind) values (tests.id('mtrip'), tests.id('truckco'), 1001, '256772123456', 'bonus');
select tests.set('mpayout', (select id::text from public.payouts where trip_id = tests.id('mtrip') and kind = 'bonus'));
update public.platform_settings set ugx_per_kes = 28.75;
select tests.act_as_service();
select tests.check(not public.b2c_sending('payout', tests.id('mpayout'), 'conv-ug'), 'M-Pesa B2C refuses a Ugandan number');
select tests.check(public.momo_sending('payout', tests.id('mpayout'), '00000000-0000-0000-0000-00000000bb01') = '{"phone": "256772123456", "amount": 1001, "currency": "UGX", "local_amount": 28778}'::jsonb,
  'mobile money payout claimed at 1001 x 28.75 rounded down');
select tests.check(public.momo_sending('payout', tests.id('mpayout'), '00000000-0000-0000-0000-00000000bb02') is null, 'a payout already sending cannot be claimed twice');
select tests.check((public.b2c_result('00000000-0000-0000-0000-00000000bb01', false, null, 'Wallet limit reached') ->> 'ok')::boolean = false, 'failed payout result recorded');
reset role;
select tests.check((select status = 'queued' and b2c_error = 'Wallet limit reached' from public.payouts where id = tests.id('mpayout')), 'failed payout goes back in the queue');
select tests.act_as_service();
select tests.check(public.momo_sending('payout', tests.id('mpayout'), '00000000-0000-0000-0000-00000000bb03') is not null, 'it can be sent again');
select tests.check((public.b2c_result('00000000-0000-0000-0000-00000000bb03', true, 'AIRTEL9', null) ->> 'ok')::boolean, 'paid payout result recorded');
reset role;
select tests.check((select status = 'paid' and reference = 'AIRTEL9' and currency = 'UGX' from public.payouts where id = tests.id('mpayout')), 'payout paid with the network reference');

-- A Kenyan payout is never claimed for mobile money.
insert into public.payouts (trip_id, carrier_id, amount, phone, kind) values (tests.id('mtrip'), tests.id('truckco'), 500, '254712000013', 'tip');
select tests.act_as_service();
select tests.check(public.momo_sending('payout', (select id from public.payouts where trip_id = tests.id('mtrip') and kind = 'tip'), gen_random_uuid()) is null, 'Kenyan payouts stay on M-Pesa');
select tests.check(public.b2c_sending('payout', (select id from public.payouts where trip_id = tests.id('mtrip') and kind = 'tip'), 'conv-ke'), 'and M-Pesa B2C still sends them');

-- Wallet cash-outs to a Tanzanian number.
select tests.act_as('referred');
select tests.expect_error('select public.request_cashout(500, ''255123'')', 'mobile money number');
select tests.set('tzrefund', public.request_cashout(500, '255754123456')::text);
select tests.check((select kind = 'cashout' and reason like '%mobile money +255754123456' from public.wallet_entries where account_id = auth.uid() order by created_at desc limit 1), 'cash-out to a Tanzanian number leaves the wallet');
select tests.act_as_service();
select tests.check(public.momo_sending('refund', tests.id('tzrefund'), gen_random_uuid()) ->> 'currency' = 'TZS', 'Tanzanian cash-out is sent in TZS');

-- Only admins change the rates.
select tests.act_as('owner');
select tests.expect_error($$select public.admin_update_settings('{"ugx_per_kes": 1}')$$, 'Admins only');
select tests.act_as('admin');
select public.admin_update_settings('{"ugx_per_kes": 29.1, "tzs_per_kes": 19.5, "rwf_per_kes": 11.2, "momo_max_kes": 120000}');
select tests.check((select ugx_per_kes = 29.1 and tzs_per_kes = 19.5 and rwf_per_kes = 11.2 and momo_max_kes = 120000 from public.platform_settings), 'admin sets the mobile money rates');
select tests.expect_error($$select public.admin_update_settings('{"rwf_per_kes": 0}')$$, 'rwf_per_kes_check');
reset role;

-- The 15-minute check only sees mobile money payouts that started sending a while ago.
select tests.check((select sending_since > now() - interval '1 minute' from public.refunds where id = tests.id('tzrefund')), 'sending time is recorded when a cash-out is claimed');
