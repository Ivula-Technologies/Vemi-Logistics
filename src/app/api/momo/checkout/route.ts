import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isMomoCountry, kesToLocal, MOMO_COUNTRIES, momoCountryOf, normalizeMobileMoneyPhone, rateFor, statementMessage } from "@/lib/mobile-money";
import { pawapayConfigured, predictProvider, requestDeposit } from "@/lib/pawapay";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

const MAX_TIP = 50_000;

/**
 * Mobile money in Uganda, Tanzania or Rwanda: sends a PIN prompt to the shipper's phone for the trip balance
 * (or part of it) or a tip, in the local currency at the rate ops set. The trip itself stays in KES.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in to pay." }, { status: 401 });
  if (!pawapayConfigured()) return NextResponse.json({ error: "Mobile money outside Kenya is not switched on yet. Pay by card or bank transfer, or call Vemi." }, { status: 503 });
  const body = await request.json().catch(() => null) as { tripId?: string; phone?: string; country?: string; amount?: number; purpose?: string } | null;
  if (!body?.tripId) return NextResponse.json({ error: "Trip missing." }, { status: 400 });
  if (!isMomoCountry(body.country)) return NextResponse.json({ error: "Choose Uganda, Tanzania or Rwanda." }, { status: 400 });
  const country = body.country;
  const info = MOMO_COUNTRIES[country];
  const phone = normalizeMobileMoneyPhone(body.phone, country);
  if (!phone || momoCountryOf(phone) !== country) return NextResponse.json({ error: `Enter a ${info.name} number like ${info.example}.` }, { status: 400 });
  const purpose = body.purpose === "tip" ? "tip" : "trip";

  // Read through the user's own session: row-level security proves the trip belongs to their (business) account.
  const { data: trip } = await supabase.from("trips").select("id, ref, status, balance, carrier_id").eq("id", body.tripId).maybeSingle();
  if (!trip || trip.carrier_id === user.id) return NextResponse.json({ error: "Trip not found." }, { status: 404 });
  const { data: settings } = await supabase.from("platform_settings").select("ugx_per_kes, tzs_per_kes, rwf_per_kes, momo_max_kes").single();
  const rate = rateFor(country, settings);
  if (!rate) return NextResponse.json({ error: "The exchange rate is not set. Call Vemi." }, { status: 503 });
  const limit = settings?.momo_max_kes ?? 150000;

  let amount: number;
  if (purpose === "tip") {
    if (!["delivered", "completed"].includes(trip.status)) return NextResponse.json({ error: "You can tip once the goods are delivered." }, { status: 409 });
    amount = Math.round(Number(body.amount));
    if (!(amount >= 50 && amount <= MAX_TIP)) return NextResponse.json({ error: `Tip between KES 50 and KES ${MAX_TIP.toLocaleString("en-KE")}.` }, { status: 400 });
  } else {
    if (trip.balance <= 0) return NextResponse.json({ error: "Nothing is owed on this trip." }, { status: 409 });
    const asked = body.amount === undefined ? Math.min(trip.balance, limit) : Math.round(Number(body.amount));
    if (!(asked >= 10 && asked <= trip.balance)) return NextResponse.json({ error: `Enter an amount between KES 10 and KES ${trip.balance.toLocaleString("en-KE")}.` }, { status: 400 });
    if (asked > limit) return NextResponse.json({ error: `Mobile money takes up to KES ${limit.toLocaleString("en-KE")} at a time. Pay in parts, by card, or by bank transfer.` }, { status: 400 });
    amount = asked;
  }
  const local = kesToLocal(amount, rate, "collect");

  const admin = createAdminClient();
  const { count } = await admin.from("payments").select("id", { count: "exact", head: true }).eq("trip_id", trip.id).gte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString());
  if ((count ?? 0) >= 5) return NextResponse.json({ error: "Too many payment prompts. Wait a few minutes and try again." }, { status: 429 });

  let provider;
  try {
    provider = await predictProvider(phone);
  } catch (error) {
    console.error("pawaPay provider lookup failed", error);
    return NextResponse.json({ error: "Could not reach mobile money. Check your connection and try again." }, { status: 502 });
  }
  if (!provider || provider.phone !== phone) return NextResponse.json({ error: `That number is not on ${info.networks}. Check it and try again.` }, { status: 400 });

  const { data: owner } = await admin.from("trips").select("shipper_id").eq("id", trip.id).single();
  const depositId = randomUUID();
  // Record it first, so a fast callback always finds the payment.
  const { data: payment, error } = await admin.from("payments").insert({
    trip_id: trip.id, shipper_id: owner!.shipper_id, method: "momo", amount, phone, purpose, recorded_by: user.id,
    currency: info.currency, local_amount: local, momo_deposit_id: depositId, momo_provider: provider.provider,
  }).select("id").single();
  if (error) { console.error("Could not record mobile money payment", error); return NextResponse.json({ error: "Could not record the payment. Please try again." }, { status: 500 }); }

  try {
    const sent = await requestDeposit({ depositId, phone, provider: provider.provider, amount: local, currency: info.currency,
      message: statementMessage(`Vemi ${purpose === "tip" ? "tip" : "trip"} ${trip.ref}`), reference: trip.ref });
    if (!sent.accepted) {
      await admin.rpc("fail_momo_payment", { p_deposit_id: depositId, p_description: sent.description, p_raw: null });
      return NextResponse.json({ error: sent.description }, { status: 502 });
    }
  } catch (error) {
    // Unknown whether pawaPay got it: leave it pending. The status check settles it either way.
    console.error("pawaPay deposit request failed", error);
  }
  return NextResponse.json({ paymentId: payment.id, amount, local, currency: info.currency, message: `Check your phone and approve ${info.currency} ${local.toLocaleString("en-KE")} with your PIN.` });
}
