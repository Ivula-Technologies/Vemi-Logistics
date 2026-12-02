/**
 * The match desk: helps you (ops) find a truck by hand for a load nobody has bid on yet.
 * In the first weeks a marketplace has few trucks, so a phone call or a WhatsApp from you is what moves
 * the first loads. Everything here is pure so it can be tested without a database.
 */
import { TRUCK_TYPES, straightLineKm, type TruckType } from "@/lib/pricing";
import { eatToday, formatKes } from "@/lib/utils";

/** A free truck this close to the pickup is a strong match. */
export const NEAR_PICKUP_KM = 150;
/** A load with no bids after this many hours goes to the top of the desk. */
export const WAITING_HOURS = 2;

type Point = { lat: number; lng: number };
type PlaceLite = Point & { name: string; country: string };

export type MatchLoad = {
  id: string; ref: string; origin_id: string; destination_id: string; truck_type: TruckType; weight_tonnes: number;
  border_crossings: number; pickup_date: string; price: number; instant_book: boolean; part_load: boolean; created_at: string; status: string;
};
export type MatchCarrier = { id: string; business_name: string; base_town: string | null; cross_border: boolean; countries: string[]; rating_avg: number | null; status: string };
export type MatchTruck = { carrier_id: string; truck_type: TruckType; capacity_tonnes: number; active: boolean };
export type MatchFree = { carrier_id: string; truck_type: TruckType; place_id: string; lat: number | null; lng: number | null; available_from: string; expires_at: string };

export type Match = { carrierId: string; score: number; reasons: string[]; kmFromPickup: number | null };

export type Urgency = "urgent" | "waiting" | "new";

/** How badly a load needs your help: pickup today or tomorrow with no bids is urgent. */
export function urgency(load: Pick<MatchLoad, "created_at" | "pickup_date">, bids: number, now = new Date()): Urgency | null {
  if (bids > 0) return null;
  const today = eatToday(now);
  const tomorrow = eatToday(new Date(now.getTime() + 86_400_000));
  if (load.pickup_date <= tomorrow && load.pickup_date >= today) return "urgent";
  const hours = (now.getTime() - new Date(load.created_at).getTime()) / 3_600_000;
  return hours >= WAITING_HOURS ? "waiting" : "new";
}

const URGENCY_ORDER: Record<Urgency | "has_bids", number> = { urgent: 0, waiting: 1, new: 2, has_bids: 3 };

/** Desk order: urgent first, then waiting, then new, then loads that already have bids; earliest pickup first within each. */
export function deskOrder<T extends { load: Pick<MatchLoad, "pickup_date" | "created_at">; urgency: Urgency | null }>(rows: T[]) {
  return [...rows].sort((a, b) => URGENCY_ORDER[a.urgency ?? "has_bids"] - URGENCY_ORDER[b.urgency ?? "has_bids"]
    || a.load.pickup_date.localeCompare(b.load.pickup_date) || a.load.created_at.localeCompare(b.load.created_at));
}

function townMatches(baseTown: string | null, place: PlaceLite | undefined) {
  if (!baseTown || !place) return false;
  const town = baseTown.trim().toLowerCase();
  const name = place.name.toLowerCase();
  return town.length >= 3 && (name.includes(town) || town.includes(name.split(/[\s,(]/)[0]));
}

/**
 * Verified carriers who could take this load, best first. A carrier qualifies with an active truck of the
 * right type that can carry the weight, and, for a cross-border load, cross-border papers for the destination
 * country. The score favours a free truck near the pickup, then a home town at the pickup, then rating.
 */
export function rankCarriers(
  load: MatchLoad,
  carriers: MatchCarrier[],
  trucks: MatchTruck[],
  free: MatchFree[],
  places: Map<string, PlaceLite>,
  options: { exclude?: Set<string>; now?: Date; limit?: number } = {},
): Match[] {
  const now = options.now ?? new Date();
  const origin = places.get(load.origin_id);
  const destination = places.get(load.destination_id);
  const fits = new Set(trucks.filter((t) => t.active && t.truck_type === load.truck_type && Number(t.capacity_tonnes) >= Number(load.weight_tonnes)).map((t) => t.carrier_id));
  const matches: Match[] = [];
  for (const carrier of carriers) {
    if (carrier.status !== "verified" || !fits.has(carrier.id) || options.exclude?.has(carrier.id)) continue;
    if (load.border_crossings > 0) {
      if (!carrier.cross_border) continue;
      if (destination && !carrier.countries.includes(destination.country)) continue;
    }
    const reasons: string[] = [`Has a ${TRUCK_TYPES[load.truck_type].short.toLowerCase()}`];
    let score = 10;
    let kmFromPickup: number | null = null;
    for (const f of free) {
      if (f.carrier_id !== carrier.id || f.truck_type !== load.truck_type || new Date(f.expires_at) <= now || f.available_from > load.pickup_date) continue;
      const at = f.lat !== null && f.lng !== null ? { lat: f.lat, lng: f.lng } : places.get(f.place_id);
      if (!at || !origin) continue;
      const km = Math.round(straightLineKm(at, origin));
      if (kmFromPickup === null || km < kmFromPickup) kmFromPickup = km;
    }
    if (kmFromPickup !== null && kmFromPickup <= NEAR_PICKUP_KM) { score += 50 - Math.floor(kmFromPickup / 10); reasons.unshift(`Free truck ${kmFromPickup} km from pickup`); }
    else if (kmFromPickup !== null) { score += 5; reasons.push(`Free truck ${kmFromPickup} km away`); }
    if (townMatches(carrier.base_town, origin)) { score += 20; reasons.push(`Based in ${carrier.base_town}`); }
    if (load.border_crossings > 0) reasons.push("Cross-border");
    if (carrier.rating_avg) { score += Number(carrier.rating_avg) * 2; reasons.push(`Rated ${Number(carrier.rating_avg).toFixed(1)}`); }
    matches.push({ carrierId: carrier.id, score, reasons, kmFromPickup });
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 8);
}

function shortDate(date: string) {
  return new Intl.DateTimeFormat("en-KE", { day: "numeric", month: "short", timeZone: "Africa/Nairobi" }).format(new Date(`${date}T09:00:00+03:00`));
}

function routeOf(load: MatchLoad, places: Map<string, PlaceLite>) {
  return `${places.get(load.origin_id)?.name ?? load.origin_id} → ${places.get(load.destination_id)?.name ?? load.destination_id}`;
}

/** A WhatsApp message to one truck owner about one load, in English then Kiswahili. */
export function carrierPitch(load: MatchLoad, places: Map<string, PlaceLite>, site: string, name?: string | null) {
  const route = routeOf(load, places);
  const truck = TRUCK_TYPES[load.truck_type].short.toLowerCase();
  const tonnes = `${Number(load.weight_tonnes)} t`;
  const when = shortDate(load.pickup_date);
  const url = `${site}/board/${load.id}`;
  const offer = load.instant_book ? `Book it now at ${formatKes(load.price)}` : `Offered ${formatKes(load.price)}, bid your price`;
  const ofa = load.instant_book ? `Lipa ${formatKes(load.price)}, chukua sasa` : `Bei ${formatKes(load.price)}, weka bei yako`;
  const hi = name ? `Hi ${name.split(" ")[0]}` : "Hi";
  return `${hi}, this is Vemi. A load for your ${truck}: ${route}, ${tonnes}, pickup ${when}. ${offer}: ${url}\n\n`
    + `Habari! Mzigo kwa ${truck} yako: ${route}, ${tonnes}, kubeba ${when}. ${ofa}: ${url}`;
}

/** A post for truck-owner WhatsApp and Facebook groups. It brings new carriers to the partner sign-up. */
export function groupPost(load: MatchLoad, places: Map<string, PlaceLite>, site: string) {
  const route = routeOf(load, places);
  const truck = TRUCK_TYPES[load.truck_type].short;
  const when = shortDate(load.pickup_date);
  const join = `${site}/partners/loads`;
  return `🚚 LOAD AVAILABLE: ${route}\n${truck}, ${Number(load.weight_tonnes)} t, pickup ${when}, ${formatKes(load.price)}${load.border_crossings ? ", cross-border" : ""}.\n`
    + `Paid to M-Pesa after delivery. Truck owners: see this load and more, join Vemi Partner free and book: ${join}\n\n`
    + `MZIGO UPO: ${route}, ${truck}, kubeba ${when}, ${formatKes(load.price)}. Malipo kwa M-Pesa. Jiunge bure: ${join}`;
}

/** One line per waiting load, for the ops email. */
export function waitingLine(load: MatchLoad, places: Map<string, PlaceLite>, level: Urgency) {
  const flag = level === "urgent" ? "URGENT " : "";
  return `${flag}${load.ref}: ${routeOf(load, places)}, ${TRUCK_TYPES[load.truck_type].short}, pickup ${shortDate(load.pickup_date)}, ${formatKes(load.price)}`;
}
