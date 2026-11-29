import "server-only";
import { depositStatus, payoutStatus } from "@/lib/pawapay";
import { createAdminClient } from "@/lib/supabase/admin";
import { notifyOps, notifyUser } from "@/lib/notify";
import { sendReceipt } from "@/lib/trip-notify";
import { formatLocal } from "@/lib/mobile-money";
import { formatKes } from "@/lib/utils";

type PaidTrip = { id: string; ref: string; status: string; carrier_id: string } | null;

/**
 * Looks a mobile money payment up with pawaPay and records the outcome. Safe to call any number of times
 * (callback, the pay screen polling, the 15-minute cron): the database records each payment once.
 */
export async function settleDeposit(depositId: string): Promise<"paid" | "failed" | "pending"> {
  const admin = createAdminClient();
  const { data: payment } = await admin.from("payments").select("id, trip_id, amount, currency, local_amount, status, created_at")
    .eq("momo_deposit_id", depositId).eq("method", "momo").maybeSingle();
  if (!payment) return "failed";
  if (payment.status !== "pending") return payment.status as "paid" | "failed";
  const result = await depositStatus(depositId);
  if (result.state === "pending") return "pending";
  if (result.state === "not_found") {
    // pawaPay never got it (the request failed on the way). Give it a few minutes before calling it failed.
    if (Date.now() - new Date(payment.created_at).getTime() < 10 * 60 * 1000) return "pending";
    await admin.rpc("fail_momo_payment", { p_deposit_id: depositId, p_description: "The payment request did not reach the network. Nothing was charged.", p_raw: null });
    return "failed";
  }
  if (result.state === "failed") {
    await admin.rpc("fail_momo_payment", { p_deposit_id: depositId, p_description: result.description, p_raw: result.raw });
    return "failed";
  }
  if (result.currency !== payment.currency) {
    console.error("Mobile money currency mismatch", depositId, result.currency, payment.currency);
    await admin.rpc("fail_momo_payment", { p_deposit_id: depositId, p_description: `Paid in ${result.currency}, expected ${payment.currency}. Vemi will contact you.`, p_raw: result.raw });
    return "failed";
  }
  const { data: trip, error } = await admin.rpc("apply_momo_payment", { p_deposit_id: depositId, p_local: Math.floor(result.amount), p_receipt: result.receipt, p_raw: result.raw });
  if (error) throw error;
  const paid = trip as PaidTrip;
  if (!paid) {
    await notifyOps("Mobile money short payment", `Payment ${depositId} on a trip came in below the amount asked. Check it in Supabase and contact the shipper.`, `/trips/${payment.trip_id}`);
    return "failed";
  }
  await sendReceipt(paid.id, payment.amount, `mobile money (${formatLocal(payment.local_amount ?? 0, payment.currency ?? "")})`, depositId);
  if (paid.status === "scheduled") {
    await notifyUser(paid.carrier_id, `${paid.ref} is paid`, "The shipper paid by mobile money. Dispatch the truck: your driver can start from their trip link.", `/trips/${paid.id}`, { sms: true, key: `paid-${paid.id}` });
  }
  return "paid";
}

/** Looks a mobile money payout or cash-out up with pawaPay and marks it paid, or puts it back in the queue. */
export async function settlePayout(payoutId: string): Promise<"paid" | "failed" | "pending"> {
  const result = await payoutStatus(payoutId);
  if (result.state === "pending") return "pending";
  const ok = result.state === "completed";
  const reason = result.state === "failed" ? result.description : result.state === "not_found" ? "pawaPay has no record of this payout. Nothing was sent." : null;
  const { data, error } = await createAdminClient().rpc("b2c_result", { p_conversation: payoutId, p_ok: ok, p_receipt: ok ? result.receipt ?? payoutId : null, p_error: reason });
  if (error) throw error;
  const row = data as { kind: "payout" | "refund"; carrier_id?: string; account_id?: string; amount: number } | null;
  if (!row) return ok ? "paid" : "failed";
  if (!ok) {
    await notifyOps("Mobile money payout failed", `${formatKes(row.amount)}: ${reason}. It is back in the queue.`, row.kind === "refund" ? "/admin/refunds" : "/admin/payouts");
    return "failed";
  }
  const person = row.carrier_id ?? row.account_id;
  if (person) {
    await notifyUser(person, row.kind === "refund" ? "Wallet cash-out sent" : "Payout sent", `${formatKes(row.amount)} was sent to your mobile money (ref ${result.state === "completed" ? result.receipt ?? payoutId : payoutId}).`,
      row.kind === "refund" ? "/wallet" : "/earnings", { sms: true });
  }
  return "paid";
}
