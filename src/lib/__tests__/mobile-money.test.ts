import { describe, expect, it } from "vitest";
import { formatLocal, kesToLocal, momoCountryOf, normalizeMobileMoneyPhone, rateFor, statementMessage } from "@/lib/mobile-money";
import { displayPhone } from "@/lib/phone";

describe("mobile money numbers", () => {
  it("reads numbers the way people write them, with or without the country code", () => {
    expect(normalizeMobileMoneyPhone("+256 772 123 456")).toBe("256772123456");
    expect(normalizeMobileMoneyPhone("0772 123 456", "UG")).toBe("256772123456");
    expect(normalizeMobileMoneyPhone("0754-123-456", "TZ")).toBe("255754123456");
    expect(normalizeMobileMoneyPhone("(+250) 788 123 456")).toBe("250788123456");
    expect(normalizeMobileMoneyPhone("0788123456", "RW")).toBe("250788123456");
  });

  it("treats a local number as Kenyan unless a country is chosen", () => {
    expect(normalizeMobileMoneyPhone("0712 345 678")).toBe("254712345678");
    expect(normalizeMobileMoneyPhone("0110 345 678")).toBe("254110345678");
    expect(normalizeMobileMoneyPhone("0712 345 678", "UG")).toBe("256712345678");
  });

  it("matches the database rule: wrong lengths, networks and letters are refused", () => {
    for (const bad of ["", "abc", "+256 772 123", "256172123456", "250712345678", "255512345678", "0772 123 456 7", "25677212345a"]) {
      expect(normalizeMobileMoneyPhone(bad)).toBeNull();
    }
    expect(normalizeMobileMoneyPhone("0712345678", "RW")).toBeNull();
  });

  it("knows which country a number is in, and Kenya is M-Pesa", () => {
    expect(momoCountryOf("256772123456")).toBe("UG");
    expect(momoCountryOf("255754123456")).toBe("TZ");
    expect(momoCountryOf("250788123456")).toBe("RW");
    expect(momoCountryOf("254712345678")).toBeNull();
    expect(momoCountryOf(null)).toBeNull();
  });

  it("shows foreign numbers with their country code", () => {
    expect(displayPhone("256772123456")).toBe("+256 772 123 456");
    expect(displayPhone("250788123456")).toBe("+250 788 123 456");
    expect(displayPhone("254712345678")).toBe("0712 345 678");
  });
});

describe("mobile money amounts", () => {
  it("collects rounded up and pays out rounded down, in whole units", () => {
    expect(kesToLocal(1001, 28.75, "collect")).toBe(28779);
    expect(kesToLocal(1001, 28.75, "payout")).toBe(28778);
    expect(kesToLocal(1000, 28, "collect")).toBe(28000);
    expect(kesToLocal(1000, 28, "payout")).toBe(28000);
  });

  it("does not let floating point add or drop a unit on exact amounts", () => {
    // 0.1 x 3 style errors: 13 x 19.1 is 248.3 but floats give 248.29999999999998.
    expect(kesToLocal(10, 11.2, "collect")).toBe(112);
    expect(kesToLocal(10, 11.2, "payout")).toBe(112);
    expect(kesToLocal(100, 19.1, "payout")).toBe(1910);
  });

  it("takes the rate for the country, and refuses a missing or zero rate", () => {
    const rates = { ugx_per_kes: 28.5, tzs_per_kes: 19, rwf_per_kes: 0 };
    expect(rateFor("UG", rates)).toBe(28.5);
    expect(rateFor("TZ", rates)).toBe(19);
    expect(rateFor("RW", rates)).toBeNull();
    expect(rateFor("UG", null)).toBeNull();
  });

  it("formats local amounts and pawaPay statement text", () => {
    expect(formatLocal(1234567, "UGX")).toBe("UGX 1,234,567");
    expect(statementMessage("Vemi trip VM-2611-0042")).toBe("Vemi trip VM26110042");
    expect(statementMessage("Vemi payout to a very long carrier name")).toBe("Vemi payout to a very");
    expect(statementMessage("--")).toBe("Vemi Logistics");
  });
});
