import type { Metadata } from "next";
import Link from "next/link";
import { MessageCircle, Phone } from "lucide-react";
import { EmptyState, PageHeader } from "@/components/app/page-header";
import { ToneBadge } from "@/components/app/status-badge";
import { CopyText } from "@/components/app/copy-text";
import { requireRole } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { carrierPitch, deskOrder, groupPost, rankCarriers, urgency, type MatchCarrier, type MatchFree, type MatchLoad, type MatchTruck, type Urgency } from "@/lib/match";
import { TRUCK_TYPES } from "@/lib/pricing";
import { displayPhone, normalizeKenyanPhone, whatsappLink } from "@/lib/phone";
import { formatDate, formatDateTime, formatKes } from "@/lib/utils";

export const metadata: Metadata = { title: "Match desk" };

/** Enough for the first months; past this the page says so instead of hiding loads. */
const LOAD_LIMIT = 300;

const BADGE: Record<Urgency, { tone: "danger" | "warning" | "info"; label: string }> = {
  urgent: { tone: "danger", label: "Picks up within a day, no bids" },
  waiting: { tone: "warning", label: "No bids yet" },
  new: { tone: "info", label: "Just posted" },
};

/**
 * Open loads with the truck owners who could take them, so you can phone or WhatsApp them yourself.
 * Early on this is how loads get moved: the automatic alerts reach the carriers who are signed up,
 * and you reach the ones who aren't checking their phone.
 */
export default async function MatchDeskPage({ searchParams }: { searchParams: Promise<{ all?: string }> }) {
  await requireRole("admin");
  const { all } = await searchParams;
  const supabase = await createClient();
  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");
  const nowIso = new Date().toISOString();

  const [{ data: loadRows }, { count: openCount }, { data: carrierRows }, { data: truckRows }, { data: freeRows }, { data: placeRows }] = await Promise.all([
    supabase.from("loads").select("id, ref, shipper_id, origin_id, destination_id, truck_type, weight_tonnes, border_crossings, pickup_date, price, instant_book, part_load, created_at, status").eq("status", "open").order("pickup_date").limit(LOAD_LIMIT),
    supabase.from("loads").select("id", { count: "exact", head: true }).eq("status", "open"),
    supabase.from("carriers").select("id, business_name, base_town, cross_border, countries, rating_avg, status").eq("status", "verified").limit(2000),
    supabase.from("trucks").select("carrier_id, truck_type, capacity_tonnes, active").eq("active", true).limit(5000),
    supabase.from("truck_availability").select("carrier_id, place_id, lat, lng, available_from, expires_at, trucks!inner(truck_type)").gt("expires_at", nowIso).limit(2000),
    supabase.from("places").select("id, name, country, lat, lng"),
  ]);
  const loads = (loadRows ?? []) as (MatchLoad & { shipper_id: string })[];
  const loadIds = loads.map((l) => l.id);
  const carriers = (carrierRows ?? []) as MatchCarrier[];
  const [{ data: bidRows }, { data: profileRows }] = await Promise.all([
    loadIds.length ? supabase.from("bids").select("load_id, carrier_id, loads!inner(status)").eq("loads.status", "open").eq("status", "pending").limit(10000) : Promise.resolve({ data: [] as { load_id: string; carrier_id: string }[] }),
    supabase.from("profiles").select("id, full_name, phone, company").in("id", [...new Set([...carriers.map((c) => c.id), ...loads.map((l) => l.shipper_id)])].slice(0, 2000)),
  ]);
  const places = new Map((placeRows ?? []).map((p) => [p.id as string, p as { name: string; country: string; lat: number; lng: number }]));
  const people = new Map((profileRows ?? []).map((p) => [p.id as string, p as { full_name: string; phone: string | null; company: string | null }]));
  const carrierById = new Map(carriers.map((c) => [c.id, c]));
  const free = (freeRows ?? []).map((f) => ({ ...f, truck_type: (f.trucks as unknown as { truck_type: MatchFree["truck_type"] }).truck_type })) as MatchFree[];
  const bidders = new Map<string, Set<string>>();
  for (const b of bidRows ?? []) bidders.set(b.load_id, (bidders.get(b.load_id) ?? new Set()).add(b.carrier_id));

  const rows = deskOrder(loads.map((load) => ({ load, urgency: urgency(load, bidders.get(load.id)?.size ?? 0) })));
  const shown = all ? rows : rows.filter((r) => r.urgency !== null);
  const waiting = rows.filter((r) => r.urgency === "urgent" || r.urgency === "waiting").length;

  return <div>
    <PageHeader title="Match desk" description="Open loads nobody has bid on yet, with the truck owners who could take them. Phone or WhatsApp them yourself: early on, that is what moves the first loads." />
    <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
      <Link href="/admin/match" className={`rounded-full border px-3 py-1 ${all ? "" : "border-primary bg-signal-soft font-semibold"}`}>No bids yet</Link>
      <Link href="/admin/match?all=1" className={`rounded-full border px-3 py-1 ${all ? "border-primary bg-signal-soft font-semibold" : ""}`}>All open loads ({openCount ?? rows.length})</Link>
      <span className="text-muted-foreground">{waiting} waiting · {carriers.length} verified carriers</span>
      {(openCount ?? 0) > loads.length ? <span className="font-medium text-amber-700">Showing the {loads.length} earliest pickups of {openCount} open loads.</span> : null}
    </div>
    {shown.length ? <div className="space-y-4">{shown.map(({ load, urgency: level }) => {
      const shipper = people.get(load.shipper_id);
      const shipperPhone = normalizeKenyanPhone(shipper?.phone);
      const matches = rankCarriers(load, carriers, (truckRows ?? []) as MatchTruck[], free, places, { exclude: bidders.get(load.id) });
      const origin = places.get(load.origin_id)?.name ?? load.origin_id;
      const destination = places.get(load.destination_id)?.name ?? load.destination_id;
      return <section key={load.id} id={load.ref} className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b p-4">
          <div>
            <p className="text-xs text-muted-foreground">{load.ref} · posted {formatDateTime(load.created_at)}</p>
            <h2 className="text-lg font-semibold">{origin} → {destination}</h2>
            <p className="text-sm text-muted-foreground">{TRUCK_TYPES[load.truck_type].short} · {Number(load.weight_tonnes)} t{load.part_load ? " (part load)" : ""} · pickup {formatDate(load.pickup_date)} · {formatKes(load.price)}{load.instant_book ? " · instant book" : ""}{load.border_crossings ? ` · ${load.border_crossings} border${load.border_crossings > 1 ? "s" : ""}` : ""}</p>
            <p className="mt-1 text-sm">Shipper: {shipper?.company || shipper?.full_name || "?"}{shipperPhone ? <> · <a className="underline" href={`tel:+${shipperPhone}`}>{displayPhone(shipperPhone)}</a></> : null}</p>
          </div>
          <div className="flex flex-col items-end gap-2">
            {level ? <ToneBadge tone={BADGE[level].tone}>{BADGE[level].label}</ToneBadge> : <ToneBadge tone="success">{bidders.get(load.id)?.size} bid{bidders.get(load.id)?.size === 1 ? "" : "s"}</ToneBadge>}
            <div className="flex flex-wrap justify-end gap-2">
              <CopyText text={groupPost(load, places, site)} label="Copy group post" />
              <Link href={`/board/${load.id}`} className="rounded-md border px-3 py-1.5 text-sm font-medium hover:border-primary/50">Open load</Link>
            </div>
          </div>
        </div>
        {matches.length ? <ul className="divide-y">{matches.map((m) => {
          const c = carrierById.get(m.carrierId)!;
          const person = people.get(m.carrierId);
          const phone = normalizeKenyanPhone(person?.phone);
          return <li key={m.carrierId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <Link href={`/admin/carriers/${c.id}`} className="font-medium hover:underline">{c.business_name}</Link>
              <p className="text-xs text-muted-foreground">{m.reasons.join(" · ")}{c.base_town && !m.reasons.some((r) => r.startsWith("Based")) ? ` · ${c.base_town}` : ""}</p>
            </div>
            {phone ? <div className="flex gap-2">
              <a href={`tel:+${phone}`} className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:border-primary/50"><Phone className="mr-1.5 h-4 w-4" />{displayPhone(phone)}</a>
              <a href={whatsappLink(phone, carrierPitch(load, places, site, person?.full_name))} target="_blank" rel="noreferrer" className="inline-flex items-center rounded-md bg-[#25d366] px-3 py-1.5 text-sm font-semibold text-[#0b3b1f] hover:bg-[#1ebe5b]"><MessageCircle className="mr-1.5 h-4 w-4" />WhatsApp</a>
            </div> : <span className="text-xs text-muted-foreground">No phone on file</span>}
          </li>;
        })}</ul> : <p className="p-4 text-sm text-muted-foreground">No verified carrier has a {TRUCK_TYPES[load.truck_type].short.toLowerCase()} that fits{load.border_crossings ? " with papers for this border" : ""}. Copy the group post into truck-owner WhatsApp and Facebook groups to find one.</p>}
      </section>;
    })}</div> : <EmptyState title={all ? "No open loads" : "Every open load has bids"} description={all ? "New loads show here as soon as a shipper posts them." : "Nothing needs your help right now."} />}
  </div>;
}
