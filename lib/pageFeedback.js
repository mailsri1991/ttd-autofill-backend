import { supabase } from "./db.js";
import { jsonResponse, preflightResponse } from "./cors.js";

// One-question feedback card on website pages (pulse.js).
// Saves the answer in page_feedback. No email, no personal details.

const REASONS = ["price", "photos", "delivery", "browsing", "other"];
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

export default {
  async fetch(request) {
    const preflight = preflightResponse(request);
    if (preflight) return preflight;
    if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, { status: 405 });
    try {
      const b = await request.json();
      if (b.website) return jsonResponse({ ok: true }); // spam trap field
      const page = clean(b.page, 80).replace(/[^a-z0-9\-]/gi, "");
      const reason = clean(b.reason, 20);
      const other = clean(b.other_text, 300);
      if (!page || !REASONS.includes(reason)) return jsonResponse({ error: "Invalid feedback." }, { status: 400 });
      const { error } = await supabase.from("page_feedback").insert({ page, reason, other_text: other || null });
      if (error) throw error;
      return jsonResponse({ ok: true });
    } catch (err) {
      console.error("page feedback failed:", err);
      return jsonResponse({ error: "Could not save feedback." }, { status: 500 });
    }
  }
};
