/**
 * Mobile money outside Kenya (Uganda, Tanzania, Rwanda). Prices and the ledger stay in whole Kenya shillings;
 * these helpers turn a KES amount into the local currency at the rate ops set, and check phone numbers.
 * Safe to import from client components.
 */

export const MOMO_COUNTRIES = {
  UG: { name: "Uganda", currency: "UGX", dial: "256", rateKey: "ugx_per_kes", example: "0772 123 456", networks: "MTN MoMo or Airtel Money" },
  TZ: { name: "Tanzania", currency: "TZS", dial: "255", rateKey: "tzs_per_kes", example: "0754 123 456", networks: "M-Pesa, Airtel Money, Mixx by Yas or HaloPesa" },
  RW: { name: "Rwanda", currency: "RWF", dial: "250", rateKey: "rwf_per_kes", example: "0788 123 456", networks: "MTN MoMo or Airtel Money" },
} as const;

export type MomoCountry = keyof typeof MOMO_COUNTRIES;
export type MomoCurrency = (typeof MOMO_COUNTRIES)[MomoCountry]["currency"];
export type MomoRates = { ugx_per_kes: number; tzs_per_kes: number; rwf_per_kes: number };

/** National numbers after the country code (same rule as private.mobile_money_phone_ok in the database). */
const NATIONAL: Record<MomoCountry | "KE", RegExp> = {
  KE: /^[17]\d{8}$/,
  UG: /^[37]\d{8}$/,
  TZ: /^[67]\d{8}$/,
  RW: /^7[2389]\d{7}$/,
};
const DIAL: Record<MomoCountry | "KE", string> = { KE: "254", UG: "256", TZ: "255", RW: "250" };

export function isMomoCountry(value: unknown): value is MomoCountry {
  return value === "UG" || value === "TZ" || value === "RW";
}

/**
 * Any Kenyan, Ugandan, Tanzanian or Rwandan mobile number, written the way people write it
 * (+256 772 123 456, 256772123456, 0772 123 456 with a country), as digits with the country code: 256772123456.
 * A number starting with 0 is read as Kenyan unless a country is given.
 */
export function normalizeMobileMoneyPhone(input: string | null | undefined, country: MomoCountry | "KE" = "KE") {
  const digits = (input ?? "").replace(/[\s()+.-]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  for (const code of ["KE", "UG", "TZ", "RW"] as const) {
    if (digits.startsWith(DIAL[code]) && NATIONAL[code].test(digits.slice(3))) return `${DIAL[code]}${digits.slice(3)}`;
  }
  const national = digits.startsWith("0") ? digits.slice(1) : digits;
  return NATIONAL[country].test(national) ? `${DIAL[country]}${national}` : null;
}

/** The mobile money country of a normalised number, or null for Kenya (M-Pesa) and anything else. */
export function momoCountryOf(phone: string | null | undefined): MomoCountry | null {
  if (!phone) return null;
  for (const code of ["UG", "TZ", "RW"] as const) if (phone.startsWith(MOMO_COUNTRIES[code].dial)) return code;
  return null;
}

export function rateFor(country: MomoCountry, rates: Partial<MomoRates> | null | undefined) {
  const rate = Number(rates?.[MOMO_COUNTRIES[country].rateKey]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * KES to whole local units. Collections round up (Vemi never collects less than the KES it records);
 * payouts round down (Vemi never sends more than the KES it owes). The tiny epsilon keeps 1001 x 28.75
 * from becoming 28778.000000004 and rounding up to 28779.
 */
export function kesToLocal(kes: number, rate: number, direction: "collect" | "payout") {
  const exact = kes * rate;
  return direction === "collect" ? Math.ceil(exact - 1e-6) : Math.floor(exact + 1e-6);
}

export function formatLocal(amount: number, currency: string) {
  return `${currency} ${Math.round(amount).toLocaleString("en-KE")}`;
}

/** pawaPay allows 4 to 22 letters, digits and spaces on the customer's statement. */
export function statementMessage(text: string) {
  const clean = text.replace(/[^A-Za-z0-9 ]/g, "").replace(/\s+/g, " ").trim().slice(0, 22).trim();
  return clean.length >= 4 ? clean : "Vemi Logistics";
}
