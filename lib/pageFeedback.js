import { supabase } from "./db.js";
import { jsonResponse, preflightResponse } from "./cors.js";

// One-question feedback card on website pages (pulse.js).
// Saves the answer in page_feedback and emails the owner.
// "Price is a bit high" can also carry the item, the price they would pay, and an optional
// phone or email they chose to leave so the owner can get back to them about that price.

const REASONS = ["price", "photos", "delivery", "browsing", "other"];
const LABELS = { price: "Price is a bit high", photos: "Want to see more photos or pages inside", delivery: "Delivery time is too long", browsing: "Just browsing for now", other: "Something else" };
const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function notifyOwner(page, reason, other, offer) {
  const apiKey = process.env.BREVO_API_KEY;
  const owner = process.env.SUPPORT_INBOX_EMAIL || process.env.BREVO_SENDER_EMAIL;
  if (!apiKey || !owner) return;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;color:#2b2118;font-size:15px;line-height:1.55">
<p style="margin:0 0 10px"><b>New survey answer</b> on <b>${esc(page)}</b></p>
<p style="margin:0 0 6px">What's stopping you from ordering today?</p>
<p style="margin:0 0 6px;font-size:17px;color:#6e1d10"><b>${esc(LABELS[reason])}</b></p>
${other ? `<p style="margin:0;padding:10px;background:#fffaf2;border:1px solid #eadbc3;border-radius:8px">"${esc(other)}"</p>` : ""}
${offer ? `<table style="border-collapse:collapse;font-size:15px">${[["Item", offer.item], ["Would pay", offer.offer_price], ["Contact", offer.contact || "Not given"]].filter((r) => r[1]).map((r) => `<tr><td style="padding:4px 16px 4px 0;color:#6b5847">${r[0]}</td><td style="padding:4px 0"><b>${esc(r[1])}</b></td></tr>`).join("")}</table>` : ""}
</div>`;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" },
      to: [{ email: owner }],
      subject: `Survey answer (${page}): ${LABELS[reason]}${offer?.offer_price ? `, would pay ${offer.offer_price}` : ""}`,
      htmlContent: html
    })
  });
  if (!res.ok) console.error("Brevo survey email failed:", res.status, await res.text());
}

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
      const row = { page, reason, other_text: other || null };
      // Only for the price answer, and only when they typed something, so every other
      // answer (and older copies of pulse.js) saves exactly as before.
      const typed = { offer_price: clean(b.offer_price, 40).replace(/\s+/g, " "), contact: clean(b.contact, 100) };
      const offer = reason === "price" && (typed.offer_price || typed.contact) ? { item: clean(b.item, 60), ...typed } : null;
      if (offer) for (const k in offer) row[k] = offer[k] || null;
      const { error } = await supabase.from("page_feedback").insert(row);
      if (error) throw error;
      try { await notifyOwner(page, reason, other, offer); } catch (e) { console.error("survey email failed:", e); }
      return jsonResponse({ ok: true });
    } catch (err) {
      console.error("page feedback failed:", err);
      return jsonResponse({ error: "Could not save feedback." }, { status: 500 });
    }
  }
};
