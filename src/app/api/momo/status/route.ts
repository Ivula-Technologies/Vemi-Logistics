import { NextResponse } from "next/server";
import { settleDeposit } from "@/lib/momo-settle";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

/** The pay screen polls this. If the callback is late, ask pawaPay directly once the prompt is 30 seconds old. */
export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in." }, { status: 401 });
  const id = new URL(request.url).searchParams.get("paymentId");
  if (!id) return NextResponse.json({ error: "Payment missing." }, { status: 400 });
  // Through the user's session, so only the shipper's own account can poll it.
  const { data: payment } = await supabase.from("payments").select("id, method, status, result_description, created_at").eq("id", id).maybeSingle();
  if (!payment || payment.method !== "momo") return NextResponse.json({ error: "Payment not found." }, { status: 404 });
  if (payment.status !== "pending" || Date.now() - new Date(payment.created_at).getTime() < 30_000) {
    return NextResponse.json({ status: payment.status, message: payment.result_description });
  }
  const { data: full } = await createAdminClient().from("payments").select("momo_deposit_id").eq("id", id).single();
  if (!full?.momo_deposit_id) return NextResponse.json({ status: "pending" });
  try {
    const state = await settleDeposit(full.momo_deposit_id);
    if (state === "failed") {
      const { data: after } = await supabase.from("payments").select("result_description").eq("id", id).maybeSingle();
      return NextResponse.json({ status: "failed", message: after?.result_description });
    }
    return NextResponse.json({ status: state });
  } catch (error) {
    console.error("Mobile money status check failed", error);
    return NextResponse.json({ status: "pending" });
  }
}
