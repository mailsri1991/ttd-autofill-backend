import { supabase } from "./db.js";
import { jsonResponse, preflightResponse } from "./cors.js";

// Recent real paid orders for the "live orders" feed on the calendar page.
// Returns only product, city and time. No names, phones, emails or addresses.
const LABEL = { bundle: "the Calendar + Diary", calendar: "the Wall Calendar", diary: "the Diary" };
const BATCH = { calendar: 15, diary: 10 };   // first print batch ordered from the printer

export default {
  async fetch(request) {
    const pre = preflightResponse(request);
    if (pre) return pre;
    try {
      const since = new Date(Date.now() - 30 * 864e5).toISOString();
      const { data, error } = await supabase
        .from("merch_orders")
        .select("product, qty, city, paid_at")
        .in("status", ["paid", "printing", "shipped", "delivered"])
        .not("paid_at", "is", null)
        .order("paid_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      let cal = 0, dia = 0;
      for (const o of data) {
        const q = o.qty || 1;
        if (o.product === "bundle" || o.product === "calendar") cal += q;
        if (o.product === "bundle" || o.product === "diary") dia += q;
      }
      const recent = data.filter(o => o.paid_at >= since).slice(0, 10).map(o => ({
        item: LABEL[o.product] || "a calendar",
        city: String(o.city || "").trim().replace(/\b\w/g, c => c.toUpperCase()).slice(0, 30),
        at: o.paid_at
      }));
      return jsonResponse(
        { recent, left: { calendar: Math.max(0, BATCH.calendar - cal), diary: Math.max(0, BATCH.diary - dia) } },
        { headers: { "Cache-Control": "public, max-age=60, s-maxage=120" } }
      );
    } catch (e) {
      console.error("merch recent failed:", e);
      return jsonResponse({ recent: [], left: null });
    }
  }
};
