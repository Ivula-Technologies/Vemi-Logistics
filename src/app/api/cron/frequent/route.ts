import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { cronAuthorized } from "@/lib/cron";
import { notifyOps, notifyUser } from "@/lib/notify";
import { announceLoad } from "@/lib/load-alerts";
import { ALERTS } from "@/lib/trips";
import { pawapayConfigured } from "@/lib/pawapay";
import { settleDeposit, settlePayout } from "@/lib/momo-settle";

export const dynamic = "force-dynamic";

type Watch = { alerts: { trip_id: string; ref: string; alert: keyof typeof ALERTS; carrier_id: string }[]; announce: string[] };

/**
 * Mobile money whose callback never came: ask pawaPay about payments waiting for over 2 minutes (up to 2 days)
 * and payouts or cash-outs that have been sending for over 10 minutes.
 */
async function reconcileMobileMoney() {
  if (!pawapayConfigured()) return { deposits: 0, payouts: 0 };
  const admin = createAdminClient();
  const now = Date.now();
  const [{ data: deposits }, { data: payouts }, { data: refunds }] = await Promise.all([
    admin.from("payments").select("momo_deposit_id").eq("method", "momo").eq("status", "pending")
      .lt("created_at", new Date(now - 2 * 60 * 1000).toISOString()).gt("created_at", new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString()).limit(50),
    admin.from("payouts").select("b2c_conversation_id").eq("status", "sending").not("currency", "is", null).lt("sending_since", new Date(now - 10 * 60 * 1000).toISOString()).limit(50),
    admin.from("refunds").select("b2c_conversation_id").eq("status", "sending").not("currency", "is", null).lt("sending_since", new Date(now - 10 * 60 * 1000).toISOString()).limit(50),
  ]);
  let settled = 0;
  for (const row of deposits ?? []) {
    try { if ((await settleDeposit(row.momo_deposit_id)) !== "pending") settled += 1; } catch (error) { console.error("Mobile money deposit check failed", row.momo_deposit_id, error); }
  }
  let sent = 0;
  for (const row of [...(payouts ?? []), ...(refunds ?? [])]) {
    if (!row.b2c_conversation_id) continue;
    try { if ((await settlePayout(row.b2c_conversation_id)) !== "pending") sent += 1; } catch (error) { console.error("Mobile money payout check failed", row.b2c_conversation_id, error); }
  }
  return { deposits: settled, payouts: sent };
}

/**
 * Every 15 minutes from cPanel cron: truck watch (no signal or stopped too long, like Uber's RideCheck),
 * announcing loads whose favourites-first window has closed, and mobile money with a missing callback.
 */
export async function GET(request: Request) {
  if (!cronAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data, error } = await createAdminClient().rpc("run_watch_jobs");
  if (error) { console.error("Watch jobs failed", error); return NextResponse.json({ error: error.message }, { status: 500 }); }
  const watch = data as Watch;
  await Promise.all(watch.alerts.map(async (a) => {
    await notifyOps(`Truck watch: ${a.ref}`, `${ALERTS[a.alert]}. Call the driver and the carrier.`, `/trips/${a.trip_id}`, { urgent: a.alert === "no_signal" });
    await notifyUser(a.carrier_id, `Check on ${a.ref}`, `${ALERTS[a.alert]}. Is everything OK? Ask your driver to keep the trip page open, or tell Vemi on the trip chat.`, `/trips/${a.trip_id}`, { sms: true, key: `watch-${a.trip_id}-${a.alert}` });
  }));
  for (const loadId of watch.announce) await announceLoad(loadId);
  const momo = await reconcileMobileMoney().catch((err) => { console.error("Mobile money reconcile failed", err); return null; });
  return NextResponse.json({ alerts: watch.alerts.length, announced: watch.announce.length, momo });
}
