import { describe, expect, it } from "vitest";
import { carrierPitch, deskOrder, groupPost, rankCarriers, urgency, waitingLine, type MatchCarrier, type MatchLoad } from "@/lib/match";

const places = new Map([
  ["mombasa", { name: "Mombasa", country: "KE", lat: -4.0435, lng: 39.6682 }],
  ["nairobi", { name: "Nairobi", country: "KE", lat: -1.2921, lng: 36.8219 }],
  ["voi", { name: "Voi", country: "KE", lat: -3.3961, lng: 38.5561 }],
  ["kisumu", { name: "Kisumu", country: "KE", lat: -0.0917, lng: 34.768 }],
  ["kampala", { name: "Kampala", country: "UG", lat: 0.3476, lng: 32.5825 }],
]);

const now = new Date("2026-12-02T06:00:00Z"); // 09:00 in Nairobi
const load: MatchLoad = {
  id: "L1", ref: "VM-ABC123", origin_id: "mombasa", destination_id: "nairobi", truck_type: "trailer", weight_tonnes: 24, border_crossings: 0,
  pickup_date: "2026-12-05", price: 120000, instant_book: true, part_load: false, created_at: "2026-12-01T06:00:00Z", status: "open",
};
const carrier = (id: string, extra: Partial<MatchCarrier> = {}): MatchCarrier => ({ id, business_name: id, base_town: null, cross_border: false, countries: ["KE"], rating_avg: null, status: "verified", ...extra });
const trailer = (carrier_id: string, capacity_tonnes = 28) => ({ carrier_id, truck_type: "trailer" as const, capacity_tonnes, active: true });

describe("match desk", () => {
  it("flags loads with no bids by how soon they pick up", () => {
    expect(urgency(load, 2, now)).toBeNull();
    expect(urgency(load, 0, now)).toBe("waiting");
    expect(urgency({ ...load, created_at: "2026-12-02T05:30:00Z" }, 0, now)).toBe("new");
    expect(urgency({ ...load, pickup_date: "2026-12-03" }, 0, now)).toBe("urgent");
    expect(urgency({ ...load, pickup_date: "2026-12-02", created_at: "2026-12-02T05:59:00Z" }, 0, now)).toBe("urgent");
  });

  it("puts urgent loads first, then waiting, new, and loads with bids", () => {
    const rows = [
      { id: "bids", load: { ...load, pickup_date: "2026-12-03" }, urgency: null },
      { id: "new", load, urgency: "new" as const },
      { id: "waiting-late", load: { ...load, pickup_date: "2026-12-09" }, urgency: "waiting" as const },
      { id: "waiting-soon", load, urgency: "waiting" as const },
      { id: "urgent", load, urgency: "urgent" as const },
    ];
    expect(deskOrder(rows).map((r) => r.id)).toEqual(["urgent", "waiting-soon", "waiting-late", "new", "bids"]);
  });

  it("ranks a free truck near the pickup above a home town, and skips trucks that don't fit", () => {
    const carriers = [carrier("home", { base_town: "Mombasa" }), carrier("free"), carrier("small"), carrier("pending", { status: "pending" }), carrier("far")];
    const trucks = [trailer("home"), trailer("free"), trailer("small", 20), trailer("pending"), trailer("far")];
    const free = [
      { carrier_id: "free", truck_type: "trailer" as const, place_id: "voi", lat: null, lng: null, available_from: "2026-12-04", expires_at: "2026-12-06T00:00:00Z" },
      { carrier_id: "far", truck_type: "trailer" as const, place_id: "kisumu", lat: null, lng: null, available_from: "2026-12-04", expires_at: "2026-12-06T00:00:00Z" },
    ];
    const ranked = rankCarriers(load, carriers, trucks, free, places, { now });
    expect(ranked.map((m) => m.carrierId)).toEqual(["free", "home", "far"]);
    expect(ranked[0].reasons[0]).toMatch(/^Free truck \d+ km from pickup$/);
    expect(ranked[1].reasons).toContain("Based in Mombasa");
  });

  it("ignores expired or too-late availability and carriers who already bid", () => {
    const free = [{ carrier_id: "a", truck_type: "trailer" as const, place_id: "voi", lat: null, lng: null, available_from: "2026-12-08", expires_at: "2026-12-10T00:00:00Z" }];
    const ranked = rankCarriers(load, [carrier("a"), carrier("b")], [trailer("a"), trailer("b")], free, places, { now, exclude: new Set(["b"]) });
    expect(ranked).toHaveLength(1);
    expect(ranked[0].kmFromPickup).toBeNull();
  });

  it("needs cross-border papers for the destination country", () => {
    const toKampala = { ...load, destination_id: "kampala", border_crossings: 1 };
    const carriers = [carrier("local"), carrier("tz", { cross_border: true, countries: ["KE", "TZ"] }), carrier("ug", { cross_border: true, countries: ["KE", "UG"] })];
    const ranked = rankCarriers(toKampala, carriers, carriers.map((c) => trailer(c.id)), [], places, { now });
    expect(ranked.map((m) => m.carrierId)).toEqual(["ug"]);
  });

  it("writes WhatsApp messages in English and Kiswahili with the load link", () => {
    const pitch = carrierPitch(load, places, "https://vemi.example", "Juma Otieno");
    expect(pitch).toContain("Hi Juma, this is Vemi.");
    expect(pitch).toContain("Mombasa → Nairobi, 24 t, pickup 5 Dec");
    expect(pitch).toContain("Book it now at KES 120,000: https://vemi.example/board/L1");
    expect(pitch).toContain("Habari!");
    const post = groupPost({ ...load, instant_book: false }, places, "https://vemi.example");
    expect(post).toContain("LOAD AVAILABLE: Mombasa → Nairobi");
    expect(post).toContain("https://vemi.example/partners/loads");
    expect(post).toContain("MZIGO UPO");
    expect(waitingLine(load, places, "urgent")).toBe("URGENT VM-ABC123: Mombasa → Nairobi, Trailer, pickup 5 Dec, KES 120,000");
  });
});
