import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Zap } from "lucide-react";
import { Brand } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { getLang } from "@/lib/i18n-server";
import { t } from "@/lib/i18n";
import { PORTAL } from "@/lib/portal";
import { publicLoads } from "@/lib/public-loads";
import { TRUCK_TYPES } from "@/lib/pricing";
import { formatKes } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Truck loads available now | Vemi Partner",
  description: "Open truck loads in Kenya and East Africa. Join Vemi Partner free, book or bid, and get paid to M-Pesa after delivery.",
};

/**
 * A public list of open loads for truck owners who haven't joined yet: route, truck, date and price only,
 * never who the shipper is. Every card leads to the partner sign-in, so a WhatsApp group post becomes sign-ups.
 */
export default async function PublicLoadsPage() {
  const [lang, loads] = await Promise.all([getLang(), publicLoads()]);
  const date = (d: string) => new Intl.DateTimeFormat(lang === "sw" ? "sw-KE" : "en-KE", { weekday: "short", day: "numeric", month: "short", timeZone: "Africa/Nairobi" }).format(new Date(`${d}T09:00:00+03:00`));
  return <div className="min-h-screen bg-background">
    <div className="bg-[#151a24] text-white">
      <header className="mx-auto flex h-16 max-w-4xl items-center justify-between gap-2 px-4 sm:px-6">
        <Brand href={PORTAL.partner.home} label={PORTAL.partner.label} className="[&_span]:text-white/80" />
        <Button asChild><Link href={PORTAL.partner.signup}>{t(lang, "pl.join")}</Link></Button>
      </header>
      <section className="mx-auto max-w-4xl px-4 pb-10 pt-6 sm:px-6">
        <h1 className="text-3xl font-extrabold sm:text-4xl">{t(lang, "pl.loadsTitle")}</h1>
        <p className="mt-3 max-w-2xl text-white/75">{t(lang, "pl.loadsIntro")}</p>
      </section>
    </div>
    <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
      {loads.length ? <ul className="grid gap-3 sm:grid-cols-2">{loads.map((load) => <li key={load.id} className="flex flex-col rounded-xl border bg-card p-4">
        <p className="text-lg font-semibold">{load.origin} → {load.destination}</p>
        <p className="mt-1 text-sm text-muted-foreground">{TRUCK_TYPES[load.truck_type].short} · {Number(load.weight_tonnes)} t · {t(lang, "pl.pickup", { date: date(load.pickup_date) })}{load.border_crossings ? ` · ${t(lang, "pl.borders")}` : ""}</p>
        <div className="mt-3 flex items-end justify-between gap-3">
          <div><p className="text-xl font-bold">{formatKes(load.price)}</p><p className="inline-flex items-center gap-1 text-xs font-medium text-primary">{load.instant_book ? <><Zap className="h-3.5 w-3.5" />{t(lang, "pl.instant")}</> : t(lang, "pl.bid")}</p></div>
          <Button asChild size="sm" variant="outline"><Link href={`/board/${load.id}`}>{t(lang, "pl.book")}</Link></Button>
        </div>
      </li>)}</ul> : <p className="rounded-xl border bg-card p-6 text-muted-foreground">{t(lang, "pl.loadsNone")}</p>}
      <div className="mt-8 flex flex-col items-start gap-3 rounded-xl bg-[#c2410c] p-6 text-white sm:flex-row sm:items-center sm:justify-between">
        <p className="font-semibold">{t(lang, "pl.loadsJoin")}</p>
        <Button asChild variant="secondary"><Link href={PORTAL.partner.signup}>{t(lang, "pl.join")}<ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
      </div>
    </main>
  </div>;
}
