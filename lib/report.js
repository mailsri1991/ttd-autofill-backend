import { supabase } from "./db.js";

// Help and feedback in the app. The message is saved first, then goes to the support inbox by email.
const BOOKINGS = /^[a-z0-9_-]{0,30}$/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (v, max) => (typeof v === "string" ? v : "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max).toWellFormed();
const isEmail = s => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s);
const isPhone = s => /^[+0-9() -]+$/.test(s) && /^\d{10,15}$/.test(s.replace(/\D/g, ""));
const html = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function tidyReport(b) {
  const r = {
    ref: String(b?.ref || ""), kind: b?.kind, booking: String(b?.booking || ""),
    message: text(b?.message, 2000), contact: text(b?.contact, 200), version: text(b?.version, 20),
    log: b?.kind === "problem" ? text(b?.log, 30000) : ""
  };
  if (isEmail(r.contact)) r.contact = r.contact.toLowerCase();
  const ok = UUID.test(r.ref) && ["problem", "idea"].includes(r.kind) && BOOKINGS.test(r.booking) && r.message && (isEmail(r.contact) || isPhone(r.contact));
  return ok ? r : null;
}

async function call(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

export async function saveReport(r) {
  const { number, emailed } = await call("report_add", {
    p_ref: r.ref, p_kind: r.kind, p_booking: r.booking, p_message: r.message, p_contact: r.contact, p_log: r.log, p_version: r.version
  });
  if (!number) return { state: "wait" };
  const name = `QF-${number}`;
  if (!emailed) {
    // The report is safe already, so an email that fails is noted and never shown to the person.
    try { if (await emailReport(name, r)) await call("report_emailed", { p_ref: r.ref }); }
    catch (err) { console.error("report email failed:", name, err.message); }
  }
  return { state: "saved", number: name };
}

async function emailReport(name, r) {
  const to = process.env.SUPPORT_INBOX_EMAIL || process.env.BREVO_SENDER_EMAIL;
  if (!process.env.BREVO_API_KEY || !to) { console.warn("report email not set up:", name); return false; }
  const row = (a, b) => b ? `<p><strong>${a}:</strong> ${html(b)}</p>` : "";
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" },
      to: [{ email: to }],
      ...(isEmail(r.contact) ? { replyTo: { email: r.contact } } : {}),
      subject: `App ${r.kind === "problem" ? "problem" : "idea"} ${name}`,
      htmlContent: `<div style="font-family: Arial, sans-serif; font-size: 15px; color: #222;">
        ${row("Report", name)}${row("Booking", r.booking)}${row("Reply to", r.contact)}${row("App version", r.version)}
        <p style="white-space: pre-wrap;">${html(r.message)}</p>
        ${r.log ? `<p><strong>App log</strong></p><pre style="white-space: pre-wrap; font-size: 12px; background: #f5f0ea; padding: 10px;">${html(r.log)}</pre>` : ""}
      </div>`
    }),
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return true;
}
