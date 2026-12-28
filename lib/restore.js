import { createHmac, randomInt } from "node:crypto";
import { PLANS } from "./plans.js";
import { supabase } from "./db.js";
import { sendRestoreCodeEmail } from "./email.js";
import { jsonResponse } from "./cors.js";

// Restore my pass, for the app. A code goes to the email that was used for paying.
// The limits are in the database (sql/shared-pass.sql), so they hold for every copy of this server.
const LEAST_MS = 1500; // every answer takes about as long, so time doesn't tell who is a buyer

export const tidyEmail = e => {
  const s = typeof e === "string" ? e.trim().toLowerCase() : "";
  return s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : "";
};
const scrambled = (email, code) => createHmac("sha256", process.env.SUPABASE_SERVICE_KEY).update(`restore|${email}|${code}`).digest("hex");

async function call(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

// The answer is the same whether or not this email has bought a pass.
export async function askCode({ email }) {
  const to = tidyEmail(email);
  if (!to) return jsonResponse({ error: "check_email" }, { status: 400 });
  const least = new Promise(r => setTimeout(r, LEAST_MS));
  const buyer = (await call("restore_passes", { p_email: to })).length > 0;
  const code = String(randomInt(1000000)).padStart(6, "0");
  const state = await call("restore_ask", { p_email: to, p_hash: scrambled(to, code), p_buyer: buyer });
  if (state === "ok" && buyer) {
    try { await sendRestoreCodeEmail({ to, code }); } catch (err) { console.error("restore code email failed:", err.message); }
  }
  await least;
  return jsonResponse({ state: state === "ok" ? "sent" : state });
}

export async function openWithCode({ email, code }) {
  const to = tidyEmail(email), typed = String(code ?? "").replace(/\s/g, "");
  if (!to || !/^\d{6}$/.test(typed)) return jsonResponse({ state: "wrong" });
  if (!(await call("restore_try", { p_email: to, p_hash: scrambled(to, typed) }))) return jsonResponse({ state: "wrong" });
  const all = await call("restore_passes", { p_email: to });
  const works = p => p.status !== "revoked" && Date.parse(p.expires_at) > Date.now();
  const best = all.filter(works).sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0];
  return jsonResponse({
    state: "open",
    pass: best ? { key: best.license_key, plan: best.plan, expires_at: best.expires_at } : null,
    past: all.map(p => ({ plan: PLANS[p.plan]?.label || "Pass", paid_at: p.created_at, amount_paise: p.amount_paise, expires_at: p.expires_at, on: works(p) }))
  });
}
