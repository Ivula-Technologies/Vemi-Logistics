import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { cronAuthorized } from "@/lib/cron";
import { notifyUser, sendEmail, sendSms } from "@/lib/notify";
import { driverText } from "@/lib/driver-i18n";
import { DOCUMENT_KINDS } from "@/lib/trips";
import { formatDate, formatKes } from "@/lib/utils";
import { errorDigest, markRan, reportError } from "@/lib/ops";
import { deskOrder, urgency, waitingLine, type MatchLoad } from "@/lib/match";

export const dynamic = "force-dynamic";

type Jobs = {
  auto_confirmed: number; expired_loads: number;
  pickup_reminders: { id: string; ref: string; carrier_id: string; driver_id: string | null }[];
  expiring_documents: { id: string; carrier_id: string; kind: string; expires_on: string }[];
  overdue_invoices: { id: string; ref: string; shipper_id: string; balance: number; credit_due_on: string }[];
};

/**
 * Daily from cPanel cron: confirms deliveries nobody answered (queuing payouts), expires stale loads, and sends
 * pickup reminders (carrier and driver), document expiry reminders and overdue invoice reminders.
 */
export async function GET(request: Request) {
  if (!cronAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("run_daily_jobs");
  if (error) { await reportError("cron-daily", error); return NextResponse.json({ error: error.message }, { status: 500 }); }
  const jobs = data as Jobs;
  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");

  await Promise.all(jobs.pickup_reminders.map(async (trip) => {
    await notifyUser(trip.carrier_id, `${trip.ref} picks up tomorrow`, "Your truck is booked for pickup tomorrow. Check the driver has the trip link and the truck is ready.", `/trips/${trip.id}`, { sms: true, key: `remind-${trip.id}` });
    if (!trip.driver_id) return;
    const [{ data: driver }, { data: token }] = await Promise.all([
      admin.from("drivers").select("phone, language").eq("id", trip.driver_id).single(),
      admin.from("trips").select("driver_token").eq("id", trip.id).single(),
    ]);
    if (driver?.phone && token) await sendSms(driver.phone, driverText(driver.language).reminder(trip.ref, `${site}/d/${token.driver_token}`));
  }));
  await Promise.all(jobs.expiring_documents.map((doc) => notifyUser(doc.carrier_id, "A document is about to expire",
    `Your ${DOCUMENT_KINDS[doc.kind as keyof typeof DOCUMENT_KINDS] ?? doc.kind} expires on ${formatDate(doc.expires_on)}. Upload the new one so you can keep booking loads.`, "/profile#documents", { sms: true, key: `expiry-${doc.id}` })));
  await Promise.all(jobs.overdue_invoices.map((invoice) => notifyUser(invoice.shipper_id, `Invoice overdue: ${invoice.ref}`,
    `${formatKes(invoice.balance)} for ${invoice.ref} was due on ${formatDate(invoice.credit_due_on)}. Pay by M-Pesa, card or bank to keep booking on account.`, `/trips/${invoice.id}`, { sms: true })));
  // Cross-border trips picking up within a day with no customs entry yet: tell the shipper and the carrier.
  const { data: papersDue } = await admin.rpc("papers_reminders");
  const due = (papersDue ?? []) as { id: string; ref: string; shipper_id: string; carrier_id: string }[];
  await Promise.all(due.flatMap((trip) => [
    notifyUser(trip.shipper_id, `Border papers needed: ${trip.ref}`, `Trip ${trip.ref} crosses a border and picks up soon, but the customs entry (or T1) is not on the trip yet. Add the entry number, invoice and packing list so the truck is not held at the border.`, `/trips/${trip.id}#papers`, { sms: true, key: `papers-${trip.id}` }),
    notifyUser(trip.carrier_id, `Border papers missing: ${trip.ref}`, `The customs entry for ${trip.ref} is not on the trip yet. Check with the shipper before the truck leaves.`, `/trips/${trip.id}#papers`, { key: `papers-c-${trip.id}` }),
  ]));

  // The day's server errors, grouped, to the ops inbox. Nothing is sent on a clean day.
  let errors = 0;
  try {
    const digest = await errorDigest();
    if (digest && process.env.VEMI_OPS_EMAIL) {
      errors = digest.total;
      const day = new Date().toISOString().slice(0, 10);
      await sendEmail(process.env.VEMI_OPS_EMAIL, `Vemi: ${digest.total} server error${digest.total === 1 ? "" : "s"} in the last day`, digest.text, "/admin", `error-digest-${day}`);
    }
  } catch (digestError) {
    await reportError("cron-daily-digest", digestError);
  }
  // Loads nobody has bid on: one morning list for you to phone carriers about. Nothing is sent when all have bids.
  let waiting = 0;
  try {
    if (process.env.VEMI_OPS_EMAIL) {
      const { data: open } = await admin.from("loads").select("id, ref, origin_id, destination_id, truck_type, weight_tonnes, border_crossings, pickup_date, price, instant_book, part_load, created_at, status").eq("status", "open").order("pickup_date").limit(1000);
      const loads = (open ?? []) as MatchLoad[];
      if (loads.length) {
        const [{ data: bids }, { data: placeRows }] = await Promise.all([
          admin.from("bids").select("load_id, loads!inner(status)").eq("loads.status", "open").eq("status", "pending").limit(10000),
          admin.from("places").select("id, name, country, lat, lng"),
        ]);
        const bidCount = new Map<string, number>();
        for (const b of bids ?? []) bidCount.set(b.load_id, (bidCount.get(b.load_id) ?? 0) + 1);
        const places = new Map((placeRows ?? []).map((p) => [p.id as string, p as { name: string; country: string; lat: number; lng: number }]));
        const rows = deskOrder(loads.map((load) => ({ load, urgency: urgency(load, bidCount.get(load.id) ?? 0) }))).filter((r) => r.urgency === "urgent" || r.urgency === "waiting");
        waiting = rows.length;
        if (rows.length) {
          const day = new Date().toISOString().slice(0, 10);
          const text = `${rows.length} load${rows.length === 1 ? " has" : "s have"} no bids yet. Open the match desk to phone or WhatsApp the truck owners who fit.\n\n${rows.map((r) => waitingLine(r.load, places, r.urgency!)).join("\n")}`;
          await sendEmail(process.env.VEMI_OPS_EMAIL, `Vemi: ${rows.length} load${rows.length === 1 ? "" : "s"} waiting for a carrier`, text, "/admin/match", `waiting-loads-${day}`);
        }
      }
    }
  } catch (waitingError) {
    await reportError("cron-daily-waiting", waitingError);
  }
  await markRan("cron_daily", { pickup_reminders: jobs.pickup_reminders.length, errors, waiting });

  return NextResponse.json({ errors, waiting_loads: waiting, papers_reminders: due.length, auto_confirmed: jobs.auto_confirmed, expired_loads: jobs.expired_loads, pickup_reminders: jobs.pickup_reminders.length, expiring_documents: jobs.expiring_documents.length, overdue_invoices: jobs.overdue_invoices.length });
}
