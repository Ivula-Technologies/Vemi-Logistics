import "server-only";
import { timingSafeEqual } from "node:crypto";

/**
 * pawaPay Merchant API v2: one integration for mobile money in Uganda, Tanzania and Rwanda (MTN, Airtel,
 * Vodacom, Mixx by Yas, Halotel). Deposits collect from a shipper's phone; payouts send to a carrier's phone.
 * Callbacks are configured in the pawaPay dashboard. Vemi never trusts a callback body: it only says which
 * deposit or payout to look up, and the status always comes from asking pawaPay directly.
 */

function baseUrl() {
  return process.env.PAWAPAY_ENV === "production" ? "https://api.pawapay.io" : "https://api.sandbox.pawapay.io";
}

export function pawapayConfigured() {
  return Boolean(process.env.PAWAPAY_API_TOKEN && process.env.PAWAPAY_CALLBACK_SECRET);
}

async function pawapay<T>(path: string, init: { method?: string; body?: unknown } = {}) {
  const token = process.env.PAWAPAY_API_TOKEN;
  if (!token) throw new Error("Mobile money is not configured.");
  const response = await fetch(`${baseUrl()}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => null)) as T | null;
  return { status: response.status, data };
}

type FailureReason = { failureCode?: string; failureMessage?: string };
type Initiation = { status?: "ACCEPTED" | "REJECTED" | "DUPLICATE_IGNORED"; failureReason?: FailureReason; created?: string };
type Party = { type: "MMO"; accountDetails: { phoneNumber: string; provider: string } };
type Details = { status?: string; amount?: string; currency?: string; country?: string; providerTransactionId?: string; failureReason?: FailureReason };

export type MomoOutcome =
  | { state: "completed"; amount: number; currency: string; receipt: string | null; raw: unknown }
  | { state: "failed"; description: string; raw: unknown }
  | { state: "pending" }
  | { state: "not_found" };

function describe(reason: FailureReason | undefined, fallback: string) {
  return (reason?.failureMessage || reason?.failureCode || fallback).slice(0, 300);
}

/** Which network a number is on, from pawaPay. Returns null when pawaPay cannot place it. */
export async function predictProvider(phone: string) {
  const { status, data } = await pawapay<{ country?: string; provider?: string; phoneNumber?: string }>("/v2/predict-provider", { method: "POST", body: { phoneNumber: phone } });
  if (status >= 300 || !data?.provider || !data.country || !data.phoneNumber) return null;
  return { country: data.country, provider: data.provider, phone: data.phoneNumber };
}

function party(phone: string, provider: string): Party {
  return { type: "MMO", accountDetails: { phoneNumber: phone, provider } };
}

/**
 * Asks the shipper's phone to approve a payment. Returns "accepted" (the PIN prompt is on its way),
 * or "rejected" with pawaPay's reason. A duplicate id means pawaPay already has this deposit: also accepted.
 */
export async function requestDeposit(options: { depositId: string; phone: string; provider: string; amount: number; currency: string; message: string; reference: string }) {
  const { status, data } = await pawapay<Initiation>("/v2/deposits", {
    method: "POST",
    body: {
      depositId: options.depositId,
      payer: party(options.phone, options.provider),
      amount: String(options.amount),
      currency: options.currency,
      customerMessage: options.message,
      clientReferenceId: options.reference,
    },
  });
  if (data?.status === "ACCEPTED" || data?.status === "DUPLICATE_IGNORED") return { accepted: true as const };
  return { accepted: false as const, description: describe(data?.failureReason, status >= 500 ? "The mobile money service is busy. Try again in a minute." : "The payment request was refused.") };
}

export async function requestPayout(options: { payoutId: string; phone: string; provider: string; amount: number; currency: string; message: string; reference: string }) {
  const { status, data } = await pawapay<Initiation>("/v2/payouts", {
    method: "POST",
    body: {
      payoutId: options.payoutId,
      recipient: party(options.phone, options.provider),
      amount: String(options.amount),
      currency: options.currency,
      customerMessage: options.message,
      clientReferenceId: options.reference,
    },
  });
  if (data?.status === "ACCEPTED" || data?.status === "DUPLICATE_IGNORED") return { accepted: true as const };
  return { accepted: false as const, description: describe(data?.failureReason, status >= 500 ? "The mobile money service is busy." : "The payout was refused.") };
}

async function outcome(path: string): Promise<MomoOutcome> {
  const { status, data } = await pawapay<{ status?: "FOUND" | "NOT_FOUND"; data?: Details }>(path);
  if (status === 404 || data?.status === "NOT_FOUND") return { state: "not_found" };
  const details = data?.data;
  if (status >= 300 || data?.status !== "FOUND" || !details) return { state: "pending" };
  if (details.status === "COMPLETED") {
    const amount = Number(details.amount);
    if (!Number.isFinite(amount) || !details.currency) return { state: "pending" };
    return { state: "completed", amount, currency: details.currency, receipt: details.providerTransactionId ?? null, raw: details };
  }
  if (details.status === "FAILED") return { state: "failed", description: describe(details.failureReason, "The payment was not completed."), raw: details };
  // ACCEPTED, ENQUEUED, PROCESSING, IN_RECONCILIATION: not final yet.
  return { state: "pending" };
}

export function depositStatus(depositId: string) {
  return outcome(`/v2/deposits/${encodeURIComponent(depositId)}`);
}

export function payoutStatus(payoutId: string) {
  return outcome(`/v2/payouts/${encodeURIComponent(payoutId)}`);
}

/** The callback URL set in the pawaPay dashboard carries our secret in ?token=. */
export function pawapayTokenMatches(token: string | null) {
  const expected = process.env.PAWAPAY_CALLBACK_SECRET;
  if (!expected || !token) return false;
  const a = Buffer.from(token); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
