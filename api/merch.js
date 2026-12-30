import merchOrder from "../lib/merchOrder.js";
import merchVerify from "../lib/merchVerify.js";
import merchShip from "../lib/merchShip.js";
import merchEnquiry from "../lib/merchEnquiry.js";
import cabEnquiry from "../lib/cabEnquiry.js";
import pageFeedback from "../lib/pageFeedback.js";
import merchRecent from "../lib/merchRecent.js";
import gSignin from "../lib/gSignin.js";
import testers, { daily } from "../lib/testers.js";
import { jsonResponse, preflightResponse } from "../lib/cors.js";

// One function for all calendar / diary actions (keeps the project within
// Vercel's function limit): /api/merch?action=order | verify | ship | enquiry | cab | pulse | recent | gsignin | gremind | gout | testers
// The daily check (vercel.json) also looks after the app's testers. If that part fails, the calendar reminders still go.
const everyMorning = {
  async fetch(request) {
    if (process.env.CRON_SECRET && request.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`) {
      try { console.log("testers:", JSON.stringify(await daily())); } catch (err) { console.error("testers daily failed:", err.message); }
    }
    return gSignin.fetch(request);
  }
};
const ROUTES = { order: merchOrder, verify: merchVerify, ship: merchShip, enquiry: merchEnquiry, cab: cabEnquiry, pulse: pageFeedback, recent: merchRecent, gsignin: gSignin, gremind: everyMorning, gout: gSignin, testers };

export default {
  async fetch(request) {
    const preflight = preflightResponse(request);
    if (preflight) return preflight;
    const action = new URL(request.url).searchParams.get("action");
    const route = ROUTES[action];
    if (!route) return jsonResponse({ error: "Unknown action." }, { status: 400 });
    return route.fetch(request);
  }
};
