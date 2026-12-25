import crypto from "node:crypto";
import { supabase } from "./db.js";
import { jsonResponse, preflightResponse } from "./cors.js";

// Google One Tap on the calendar page.
//   POST ?action=gsignin   { credential, page }  -> verifies the Google ID token, saves name + email
//   GET  ?action=gremind   (Vercel cron, daily)  -> one reminder email to sign-ins older than 24 h with no order
//   GET  ?action=gout&e=&t=                     -> one-click "no more emails"
const CLIENT_ID = "479351950208-niqg2lphell8dds7gaakch1n6bml21gq.apps.googleusercontent.com";
const SITE = "https://www.ttddarshanautofill.com";
const PAGE_URL = `${SITE}/calendar-diary-2027.html`;
const BACKEND = "https://ttd-autofill-backend.vercel.app";

const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const token = (email) => crypto.createHmac("sha256", process.env.CRON_SECRET || "qf").update(email.toLowerCase()).digest("hex").slice(0, 24);

async function notifyOwner(name, email, page) {
  const owner = process.env.SUPPORT_INBOX_EMAIL || process.env.BREVO_SENDER_EMAIL;
  if (!process.env.BREVO_API_KEY || !owner) return;
  const when = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#2b2118;max-width:520px">
<p style="margin:0 0 10px"><b>New Google sign-in</b> on the ${esc(page || "calendar")} page</p>
<p style="margin:0">Name: <b>${esc(name || "(not shared)")}</b><br>Email: <b>${esc(email)}</b><br>Time: ${esc(when)} IST</p>
<p style="margin:12px 0 0;font-size:13px;color:#6b5b4b">If they don't order within a day, they will get one automatic reminder email.</p></div>`;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" },
      to: [{ email: owner }],
      subject: `New Google sign-in: ${name || email}`,
      htmlContent: html
    })
  });
  if (!res.ok) console.error("sign-in owner email failed:", res.status, await res.text());
}

async function signin(request) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, { status: 405 });
  const b = await request.json().catch(() => ({}));
  const cred = String(b.credential || "");
  if (!cred || cred.length > 4000) return jsonResponse({ error: "Missing sign-in." }, { status: 400 });
  const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(cred));
  if (!r.ok) return jsonResponse({ error: "Sign-in could not be verified." }, { status: 401 });
  const t = await r.json();
  const okIss = t.iss === "accounts.google.com" || t.iss === "https://accounts.google.com";
  if (t.aud !== CLIENT_ID || !okIss || String(t.email_verified) !== "true" || Number(t.exp) * 1000 < Date.now()) {
    return jsonResponse({ error: "Sign-in could not be verified." }, { status: 401 });
  }
  const email = String(t.email).toLowerCase();
  const name = String(t.name || t.given_name || "").slice(0, 80);
  const page = String(b.page || "").replace(/[^a-z0-9\-]/gi, "").slice(0, 60) || null;
  const { data: before } = await supabase.from("google_signups").select("id").eq("email", email).limit(1);
  const isNew = !before || !before.length;
  const { error } = await supabase.from("google_signups")
    .upsert({ email, name, page, last_seen_at: new Date().toISOString() }, { onConflict: "email", ignoreDuplicates: false });
  if (error) console.error("google_signups upsert failed:", error);
  if (isNew && !error) {
    try { await notifyOwner(name, email, page); } catch (e) { console.error("sign-in owner email failed:", e); }
  }
  return jsonResponse({ ok: true, name, email });
}

function reminderHtml(name, outUrl) {
  const hi = name ? `Hi ${esc(name.split(" ")[0])},` : "Hi,";
  return `<div style="margin:0;padding:24px 12px;background:#f6f1ea;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #eadbc3;border-radius:12px">
<tr><td style="background:#4a120a;border-radius:12px 12px 0 0;padding:18px 24px;color:#e8c98a;font-size:12px;letter-spacing:2px;font-weight:bold">TTD DARSHAN QUICKFILL</td></tr>
<tr><td style="padding:24px;color:#2b2118;font-size:15px;line-height:1.6">
<p style="margin:0 0 12px">${hi}</p>
<p style="margin:0 0 12px">Thank you for looking at our <b>2027 Panchanga Wall Calendar and Diary</b>. In case you would still like one, here is the link to order.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 16px"><tr><td style="background:#f7f1e6;border:1px solid #eadbc3;border-radius:8px;padding:12px 14px;font-size:14px;line-height:1.6">
Sri Venkateswara Swamy on the cover<br>A deity painting for every month<br>Daily tithi and nakshatram with ending times<br>Festivals, Ekadasi and vivaha muhurthams<br>Delivered anywhere in India in 10 to 15 working days
</td></tr></table>
<p style="margin:0 0 20px"><a href="${PAGE_URL}?utm_source=email&utm_medium=reminder" style="display:inline-block;background:#6e1d10;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 24px;border-radius:999px">See the calendar and diary</a></p>
<p style="margin:0;font-size:13px;color:#6b5b4b">Questions? Just reply to this email or write to support@ttddarshanautofill.com.</p>
</td></tr>
<tr><td style="padding:14px 24px;border-top:1px solid #eadbc3;font-size:11.5px;color:#8a7a68;line-height:1.5">You are receiving this one email because you continued with Google on our calendar page. We will not email you about it again. <a href="${outUrl}" style="color:#8a7a68">No more emails</a></td></tr>
</table></div>`;
}
function reminderText(name, outUrl) {
  return `${name ? "Hi " + name.split(" ")[0] + "," : "Hi,"}

Thank you for looking at our 2027 Panchanga Wall Calendar and Diary. In case you would still like one, here is the link to order:
${PAGE_URL}

- Sri Venkateswara Swamy on the cover
- A deity painting for every month
- Daily tithi and nakshatram with ending times
- Festivals, Ekadasi and vivaha muhurthams
- Delivered anywhere in India in 10 to 15 working days

Questions? Reply to this email or write to support@ttddarshanautofill.com.

You are receiving this one email because you continued with Google on our calendar page. We will not email you about it again.
No more emails: ${outUrl}`;
}

async function remind(request) {
  const auth = request.headers.get("authorization") || "";
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) return jsonResponse({ error: "Unauthorized" }, { status: 401 });
  const now = Date.now();
  const { data: rows, error } = await supabase.from("google_signups").select("id,email,name,created_at")
    .is("reminded_at", null).eq("opted_out", false)
    .lt("created_at", new Date(now - 24 * 3600e3).toISOString())
    .gt("created_at", new Date(now - 7 * 864e5).toISOString()).limit(100);
  if (error) throw error;
  let sent = 0, skipped = 0;
  for (const r of rows) {
    const { data: paid } = await supabase.from("merch_orders").select("id").ilike("email", r.email).not("paid_at", "is", null).limit(1);
    if (paid && paid.length) { skipped++; await supabase.from("google_signups").update({ reminded_at: new Date().toISOString() }).eq("id", r.id); continue; }
    const outUrl = `${BACKEND}/api/merch?action=gout&e=${encodeURIComponent(r.email)}&t=${token(r.email)}`;
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" },
        replyTo: { email: "support@ttddarshanautofill.com" },
        to: [{ email: r.email, name: r.name || undefined }],
        subject: "Your 2027 Panchanga calendar is waiting",
        htmlContent: reminderHtml(r.name, outUrl),
        textContent: reminderText(r.name, outUrl),
        headers: { "List-Unsubscribe": `<${outUrl}>` }
      })
    });
    if (res.ok) { sent++; await supabase.from("google_signups").update({ reminded_at: new Date().toISOString() }).eq("id", r.id); }
    else console.error("reminder send failed", res.status, await res.text());
  }
  return jsonResponse({ ok: true, sent, skipped });
}

async function optout(request) {
  const u = new URL(request.url);
  const e = String(u.searchParams.get("e") || "").toLowerCase();
  const t = u.searchParams.get("t") || "";
  let ok = false;
  if (e && t === token(e)) { await supabase.from("google_signups").update({ opted_out: true }).eq("email", e); ok = true; }
  const msg = ok ? "Done. We will not send you any more emails about the calendar." : "This link is not valid. Please email support@ttddarshanautofill.com and we will remove you.";
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><body style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;color:#2b2118;text-align:center"><h2 style="color:#6e1d10">TTD Darshan Quickfill</h2><p>${msg}</p><p><a href="${SITE}" style="color:#b5541c">Back to the website</a></p></body>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export default {
  async fetch(request) {
    const pre = preflightResponse(request);
    if (pre) return pre;
    const action = new URL(request.url).searchParams.get("action");
    try {
      if (action === "gsignin") return await signin(request);
      if (action === "gremind") return await remind(request);
      if (action === "gout") return await optout(request);
      return jsonResponse({ error: "Unknown action." }, { status: 400 });
    } catch (e) {
      console.error("google one tap error:", e);
      return jsonResponse({ error: "Something went wrong." }, { status: 500 });
    }
  }
};
