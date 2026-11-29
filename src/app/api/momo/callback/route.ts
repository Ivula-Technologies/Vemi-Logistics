import { NextResponse } from "next/server";
import { pawapayTokenMatches } from "@/lib/pawapay";
import { settleDeposit, settlePayout } from "@/lib/momo-settle";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * pawaPay deposit and payout callbacks. Set both callback URLs in the pawaPay dashboard to
 * https://<site>/api/momo/callback?token=<PAWAPAY_CALLBACK_SECRET>. The body only tells us which id to look
 * up: the outcome is always read back from pawaPay, so a forged or replayed callback cannot mark anything paid.
 */
export async function POST(request: Request) {
  if (!pawapayTokenMatches(new URL(request.url).searchParams.get("token"))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null) as { depositId?: string; payoutId?: string; data?: { depositId?: string; payoutId?: string } } | null;
  const depositId = body?.depositId ?? body?.data?.depositId;
  const payoutId = body?.payoutId ?? body?.data?.payoutId;
  try {
    if (depositId && UUID.test(depositId)) await settleDeposit(depositId);
    else if (payoutId && UUID.test(payoutId)) await settlePayout(payoutId);
  } catch (error) {
    // A non-2xx answer makes pawaPay send the callback again later.
    console.error("Mobile money callback processing failed", depositId ?? payoutId, error);
    return NextResponse.json({ error: "Retry" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
