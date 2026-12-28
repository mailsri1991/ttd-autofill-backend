import { supabase } from "../lib/db.js";
import { sendLicenseEmail } from "../lib/email.js";
import { PLANS } from "../lib/plans.js";
import { jsonResponse, preflightResponse } from "../lib/cors.js";
import { askCode, openWithCode } from "../lib/restore.js";

// Limits on repeat key emails, so nobody can use up the day's emails by asking
// again and again for the same buyer. Brevo's own sending log is the main check,
// because the memory of one server copy is lost when that copy stops.
// If Brevo can't be asked, the memory check still holds and buyers still get their key.
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const GAP_MS = 2 * MINUTE;     // time between two resends to one address
const KEYS_PER_DAY = 5;        // key emails to one address in 24 hours, the first one included
const RESENDS_PER_DAY = 40;    // resends to everyone in 24 hours, for each server copy
const EMAILS_TODAY_MAX = 260;  // Brevo gives 300 a day: the rest is kept for new buyers
const KEY_SUBJECT = "license key";

let sent = []; // { to, at } for the resends of the last 24 hours

const SOON = "We sent your key a moment ago. Please check your inbox and spam folder. You can ask again in 2 minutes.";
const ENOUGH = "Your key was already sent several times today. Please search your inbox and spam folder for \"TTD Darshan Quickfill license key\", or write to us.";
const BUSY = "We can't send more key emails right now. Please try again tomorrow, or write to us.";

async function askBrevo(path) {
  try {
    const res = await fetch(`https://api.brevo.com/v3/smtp/${path}`, {
      headers: { "api-key": process.env.BREVO_API_KEY, Accept: "application/json" },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error("resend-license limit check, Brevo not reached:", err.message);
    return null;
  }
}

// Returns the message to show when this resend must wait, or null when it may go.
function limitFromMemory(to, now) {
  sent = sent.filter(s => now - s.at < DAY);
  const mine = sent.filter(s => s.to === to);
  if (mine.some(s => now - s.at < GAP_MS)) return SOON;
  if (mine.length >= KEYS_PER_DAY) return ENOUGH;
  if (sent.length >= RESENDS_PER_DAY) return BUSY;
  return null;
}

async function limitFromBrevo(to, now) {
  if (!process.env.BREVO_API_KEY) return null;
  const [log, today] = await Promise.all([
    askBrevo(`emails?email=${encodeURIComponent(to)}&sort=desc&limit=50`),
    askBrevo("statistics/aggregatedReport?days=1")
  ]);
  const keys = (log?.transactionalEmails || [])
    .filter(m => String(m.subject || "").includes(KEY_SUBJECT) && now - Date.parse(m.date) < DAY);
  if (keys.length >= KEYS_PER_DAY) return ENOUGH;
  if (Number(today?.requests) >= EMAILS_TODAY_MAX) return BUSY;
  return null;
}

const wait = message => jsonResponse({ error: message }, { status: 429 });

export default {
  async fetch(request) {
    const preflight = preflightResponse(request);
    if (preflight) return preflight;

    try {
      const body = await request.json();
      if (body.step === "code") return await askCode(body);
      if (body.step === "restore") return await openWithCode(body);
      const { email } = body;
      if (!email) return jsonResponse({ error: "Email required." }, { status: 400 });

      const { data, error } = await supabase
        .from("licenses")
        .select("*")
        .eq("email", email)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data) return jsonResponse({ error: "No license found for that email." }, { status: 404 });

      const to = String(data.email).trim().toLowerCase();
      const now = Date.now();
      const early = limitFromMemory(to, now);
      if (early) return wait(early);
      // Counted before the wait below, so many requests at once can't slip through.
      const mark = { to, at: now };
      sent.push(mark);
      const late = await limitFromBrevo(data.email, now);
      if (late) {
        sent = sent.filter(s => s !== mark);
        return wait(late);
      }

      await sendLicenseEmail({
        to: data.email,
        licenseKey: data.license_key,
        plan: PLANS[data.plan]?.label || data.plan,
        expiresAt: data.expires_at
      });
      return jsonResponse({ ok: true });
    } catch (err) {
      console.error("resend-license error:", err);
      return jsonResponse({ error: "Could not resend license." }, { status: 500 });
    }
  }
};
