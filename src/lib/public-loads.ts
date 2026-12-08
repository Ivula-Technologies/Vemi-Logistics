import "server-only";
import { unstable_cache } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import type { TruckType } from "@/lib/pricing";
import { eatToday } from "@/lib/utils";

export type PublicLoad = { id: string; origin: string; destination: string; truck_type: TruckType; weight_tonnes: number; pickup_date: string; price: number; instant_book: boolean; border_crossings: number };

/**
 * Open loads for the public partner page. Only route, truck, date and price leave the database: never the
 * shipper, cargo notes or contacts. Loads still in a shipper's favourites-first window are left out.
 * Cached for five minutes so a busy WhatsApp group can't hammer the database.
 */
export const publicLoads = unstable_cache(async (): Promise<PublicLoad[]> => {
  if (!process.env.SUPABASE_SECRET_KEY) return [];
  try {
    const admin = createAdminClient();
    const now = new Date().toISOString();
    const { data, error } = await admin.from("loads")
      .select("id, origin_id, destination_id, truck_type, weight_tonnes, pickup_date, price, instant_book, border_crossings")
      .eq("status", "open").gte("pickup_date", eatToday()).or(`favourites_until.is.null,favourites_until.lt.${now}`)
      .order("pickup_date").limit(60);
    if (error) throw error;
    const rows = data ?? [];
    const { data: places } = await admin.from("places").select("id, name").in("id", [...new Set(rows.flatMap((r) => [r.origin_id, r.destination_id]))]);
    const name = new Map((places ?? []).map((p) => [p.id as string, p.name as string]));
    return rows.map(({ origin_id, destination_id, ...row }) => ({ ...row, truck_type: row.truck_type as TruckType, origin: name.get(origin_id) ?? origin_id, destination: name.get(destination_id) ?? destination_id }));
  } catch (error) {
    console.error("Public loads not loaded", error);
    return [];
  }
}, ["public-loads"], { revalidate: 300 });
