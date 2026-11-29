import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { depositStatus, pawapayConfigured, pawapayTokenMatches, payoutStatus, predictProvider, requestDeposit, requestPayout } from "@/lib/pawapay";

type Call = { url: string; method: string; body: unknown; auth: string | null };
let calls: Call[] = [];

function reply(status: number, json: unknown) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
  }));
}

beforeEach(() => {
  calls = [];
  vi.stubEnv("PAWAPAY_API_TOKEN", "tok");
  vi.stubEnv("PAWAPAY_CALLBACK_SECRET", "secret-1");
  vi.stubEnv("PAWAPAY_ENV", "");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("pawaPay client", () => {
  it("is switched on only with both the token and the callback secret", () => {
    expect(pawapayConfigured()).toBe(true);
    vi.stubEnv("PAWAPAY_CALLBACK_SECRET", "");
    expect(pawapayConfigured()).toBe(false);
  });

  it("sends a v2 deposit to the sandbox with the amount as a string and the phone under accountDetails", async () => {
    reply(200, { depositId: "d1", status: "ACCEPTED", created: "now" });
    const result = await requestDeposit({ depositId: "d1", phone: "256772123456", provider: "MTN_MOMO_UGA", amount: 28779, currency: "UGX", message: "Vemi trip VM1", reference: "VM-1" });
    expect(result).toEqual({ accepted: true });
    expect(calls[0]).toEqual({
      url: "https://api.sandbox.pawapay.io/v2/deposits", method: "POST", auth: "Bearer tok",
      body: { depositId: "d1", payer: { type: "MMO", accountDetails: { phoneNumber: "256772123456", provider: "MTN_MOMO_UGA" } }, amount: "28779", currency: "UGX", customerMessage: "Vemi trip VM1", clientReferenceId: "VM-1" },
    });
  });

  it("uses the production host when PAWAPAY_ENV=production", async () => {
    vi.stubEnv("PAWAPAY_ENV", "production");
    reply(200, { payoutId: "p1", status: "DUPLICATE_IGNORED" });
    expect(await requestPayout({ payoutId: "p1", phone: "250788123456", provider: "MTN_MOMO_RWA", amount: 100, currency: "RWF", message: "Vemi payout", reference: "x" })).toEqual({ accepted: true });
    expect(calls[0].url).toBe("https://api.pawapay.io/v2/payouts");
    expect((calls[0].body as { recipient: unknown }).recipient).toEqual({ type: "MMO", accountDetails: { phoneNumber: "250788123456", provider: "MTN_MOMO_RWA" } });
  });

  it("passes on pawaPay's reason when a request is rejected", async () => {
    reply(400, { status: "REJECTED", failureReason: { failureCode: "AMOUNT_OUT_OF_BOUNDS", failureMessage: "Amount above the provider limit" } });
    expect(await requestDeposit({ depositId: "d2", phone: "255754123456", provider: "VODACOM_TZA", amount: 9_000_000, currency: "TZS", message: "Vemi", reference: "r" }))
      .toEqual({ accepted: false, description: "Amount above the provider limit" });
  });

  it("reads final and in-between statuses, and treats an unknown answer as still pending", async () => {
    reply(200, { status: "FOUND", data: { status: "COMPLETED", amount: "28779.00", currency: "UGX", providerTransactionId: "MTN123" } });
    expect(await depositStatus("d1")).toMatchObject({ state: "completed", amount: 28779, currency: "UGX", receipt: "MTN123" });
    reply(200, { status: "FOUND", data: { status: "FAILED", failureReason: { failureCode: "PAYER_NOT_FOUND" } } });
    expect(await depositStatus("d1")).toMatchObject({ state: "failed", description: "PAYER_NOT_FOUND" });
    for (const status of ["ACCEPTED", "ENQUEUED", "PROCESSING", "IN_RECONCILIATION"]) {
      reply(200, { status: "FOUND", data: { status } });
      expect(await payoutStatus("p1")).toEqual({ state: "pending" });
    }
    reply(200, { status: "NOT_FOUND" });
    expect(await payoutStatus("p1")).toEqual({ state: "not_found" });
    reply(502, { error: "gateway" });
    expect(await depositStatus("d1")).toEqual({ state: "pending" });
    reply(200, { status: "FOUND", data: { status: "COMPLETED", amount: "abc", currency: "UGX" } });
    expect(await depositStatus("d1")).toEqual({ state: "pending" });
  });

  it("looks up the network for a number", async () => {
    reply(200, { country: "UGA", provider: "AIRTEL_OAPI_UGA", phoneNumber: "256752123456" });
    expect(await predictProvider("256752123456")).toEqual({ country: "UGA", provider: "AIRTEL_OAPI_UGA", phone: "256752123456" });
    expect(calls[0].body).toEqual({ phoneNumber: "256752123456" });
    reply(400, { failureReason: { failureCode: "INVALID_PHONE_NUMBER" } });
    expect(await predictProvider("2561")).toBeNull();
  });

  it("checks the callback token in constant time and refuses an empty one", () => {
    expect(pawapayTokenMatches("secret-1")).toBe(true);
    expect(pawapayTokenMatches("secret-2")).toBe(false);
    expect(pawapayTokenMatches("secret")).toBe(false);
    expect(pawapayTokenMatches(null)).toBe(false);
  });
});
