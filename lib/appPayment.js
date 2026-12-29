import { createHash, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { PLANS } from "./plans.js";
import { supabase } from "./db.js";
import { fulfillOrder } from "./fulfillOrder.js";
import { tidyEmail } from "./restore.js";
import { jsonResponse } from "./cors.js";

// Passes bought in the app. They end up in the same list as the extension's, so the key works in both.
// The app keeps a random secret and sends only its fingerprint, so nobody else can claim the pass with an order number.
const APP_PLANS = ["7d", "30d", "365d"];
const HEX = /^[0-9a-f]{64}$/;
const razorpay = () => new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
const noKeys = () => !process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET;

// The one switch for new payments from the Android app. false: the app says the payment page can't open just now, and no order is made.
// Extension and website payments, payments already started, and passes already bought don't look at it.
// Closed on 29 Dec 2026, until the Play Store version is approved. Then set it to true.
export const APP_PAYMENTS_OPEN = false;

// The app from our website names its plan "pass". A server without this file answers 400 to that and makes no order, so nobody pays too early.
export async function appOrder({ pass, plan = pass, email, proof }) {
  if (!APP_PAYMENTS_OPEN) return jsonResponse({ error: "not_ready" }, { status: 503 }); // 503 is the answer the app shows its soft message for
  const to = tidyEmail(email);
  if (!APP_PLANS.includes(plan) || !to || typeof proof !== "string" || !HEX.test(proof)) return jsonResponse({ error: "bad_request" }, { status: 400 });
  if (noKeys()) return jsonResponse({ error: "not_ready" }, { status: 503 });
  const paise = PLANS[plan].amountPaise;
  const order = await razorpay().orders.create({ amount: paise, currency: "INR", receipt: `app_${Date.now()}`, notes: { email: to, plan, source: "app" } });
  // Without this row the pass could never be given, so nobody may pay when it isn't saved.
  const { error } = await supabase.from("orders").insert({ razorpay_order_id: order.id, email: to, plan, amount_paise: paise, status: "created", source: "app", proof });
  if (error) throw error;
  return jsonResponse({ order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID });
}

// Asked by the app after paying, and again later if it was closed meanwhile. Razorpay itself is asked, never the payment screen.
export async function appPayment({ order_id, secret }) {
  if (typeof order_id !== "string" || !/^order_[A-Za-z0-9]{1,40}$/.test(order_id) || typeof secret !== "string" || !HEX.test(secret)) return jsonResponse({ error: "bad_request" }, { status: 400 });
  const { data: order, error } = await supabase.from("orders").select("*").eq("razorpay_order_id", order_id).maybeSingle();
  if (error) throw error;
  const mine = createHash("sha256").update(secret).digest("hex");
  if (!order || order.source !== "app" || !HEX.test(order.proof || "") || !timingSafeEqual(Buffer.from(mine), Buffer.from(order.proof))) return jsonResponse({ state: "unknown" });

  const { data: had, error: hadErr } = await supabase.from("licenses").select("*").eq("razorpay_order_id", order_id).maybeSingle();
  if (hadErr) throw hadErr;
  if (had) return had.status === "revoked" ? jsonResponse({ state: "unknown" }) : paid(had);

  if (noKeys()) return jsonResponse({ error: "not_ready" }, { status: 503 });
  const list = (await razorpay().orders.fetchPayments(order_id)).items || [];
  const right = x => x && x.order_id === order_id && Number(x.amount) === order.amount_paise && x.currency === "INR";
  let done = list.find(x => x.status === "captured" && right(x));
  if (!done) {
    // The bank has said yes, but the account's settings leave taking the money to us. If nobody asks, Razorpay sends it back.
    const held = list.find(x => x.status === "authorized" && right(x));
    if (held) {
      const taken = await razorpay().payments.capture(held.id, order.amount_paise, "INR");
      if (taken?.status === "captured") done = held;
    }
  }
  if (!done) return jsonResponse({ state: list.some(x => x.status === "refunded") ? "unknown" : "waiting" });
  return paid(await fulfillOrder(order_id, done.id));
}

const paid = l => jsonResponse({ state: "paid", key: l.license_key, plan: PLANS[l.plan]?.label || "Pass", expires_at: l.expires_at });
