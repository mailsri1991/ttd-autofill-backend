import { supabase } from "./db.js";
import { jsonResponse, preflightResponse } from "./cors.js";

// Cab booking enquiry from the website (tirupati-cab-booking.html).
// Saves it in cab_enquiries and emails the owner (and the customer, if they gave an email).
// No payment: the owner checks with a cab partner and replies with a fare.

const ROUTES = {
  "chennai-tirupati": "Chennai to Tirupati",
  "bangalore-tirupati": "Bangalore to Tirupati",
  "hyderabad-tirupati": "Hyderabad to Tirupati",
  "tirupati-local": "Tirupati local sightseeing",
  "other": "Other city to Tirupati"
};
const DROPS = { tirumala: "Tirumala (up the hill)", tirupati: "Tirupati town" };
const routeLabel = (e) => e.route === "other" ? `${e.from_city} to ${DROPS[e.drop_point] || "Tirupati"}` : ROUTES[e.route];
const TRIPS = { oneway: "One way", round: "Round trip", local: "Local, full day" };
const VEHICLES = { sedan: "Sedan (up to 4)", suv: "SUV / Innova (up to 7)", tempo: "Tempo Traveller (up to 12)", notsure: "Not sure, suggest one" };

const clean = (v, max) => String(v ?? "").trim().slice(0, max);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

function validate(b) {
  const d = {
    name: clean(b.name, 80),
    phone: clean(b.phone, 20).replace(/[^\d+]/g, ""),
    email: clean(b.email, 120).toLowerCase(),
    route: clean(b.route, 40),
    from_city: clean(b.from_city, 80),
    drop_point: clean(b.drop_point, 20),
    trip_type: clean(b.trip_type, 20),
    travel_date: clean(b.travel_date, 10),
    return_date: clean(b.return_date, 10),
    passengers: parseInt(b.passengers, 10),
    vehicle: clean(b.vehicle, 20),
    pickup: clean(b.pickup, 160),
    notes: clean(b.notes, 600)
  };
  if (d.name.length < 2) return { error: "Please enter your name." };
  if (!/^(\+?91)?[6-9]\d{9}$/.test(d.phone)) return { error: "Please enter a valid 10-digit mobile number." };
  if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return { error: "Please check your email address." };
  if (!d.route) d.route = d.trip_type === "local" ? "tirupati-local" : "other";
  if (!d.from_city) d.from_city = d.pickup;
  if (!ROUTES[d.route]) return { error: "Please pick a route." };
  if (d.route === "other" && d.from_city.length < 2) return { error: "Please enter where you are travelling from." };
  if (d.route !== "other") d.from_city = "";
  if (d.route === "tirupati-local") d.drop_point = "";
  else if (!DROPS[d.drop_point]) d.drop_point = "tirumala";
  if (!TRIPS[d.trip_type]) return { error: "Please pick a trip type." };
  if (!isDate(d.travel_date)) return { error: "Please pick your travel date." };
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (new Date(d.travel_date) < new Date(today.getTime() - 86400000)) return { error: "Travel date is in the past." };
  if (d.trip_type === "round") {
    if (!isDate(d.return_date)) return { error: "Please pick your return date." };
    if (d.return_date < d.travel_date) return { error: "Return date is before the travel date." };
  } else d.return_date = "";
  if (!(d.passengers >= 1 && d.passengers <= 20)) return { error: "Please enter the number of people (1 to 20)." };
  if (!VEHICLES[d.vehicle]) return { error: "Please pick a vehicle." };
  if (d.pickup.length < 3) return { error: "Please enter your pickup area." };
  return { data: d };
}

async function brevoSend(body) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) { console.warn("BREVO_API_KEY not set, skipping cab email"); return; }
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) console.error("Brevo cab send failed:", res.status, await res.text());
}
const sender = () => ({ email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" });

function table(e) {
  const row = (k, v) => v ? `<tr><td style="padding:6px 0;color:#5e4a3c;width:38%;vertical-align:top">${k}</td><td style="padding:6px 0">${v}</td></tr>` : "";
  return `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0">
  ${row("Enquiry number", `<b>${esc(e.enquiry_ref)}</b>`)}
  ${row("Route", esc(routeLabel(e)))}
  ${e.route !== "other" ? row("Drop", esc(DROPS[e.drop_point])) : ""}
  ${row("Trip", esc(TRIPS[e.trip_type]))}
  ${row("Travel date", esc(e.travel_date))}
  ${row("Return date", esc(e.return_date))}
  ${row("People", esc(e.passengers))}
  ${row("Vehicle", esc(VEHICLES[e.vehicle]))}
  ${row("Pickup", esc(e.pickup))}
  ${row("Notes", esc(e.notes))}
</table>`;
}
const shell = (title, inner) => `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#2b2118">
<div style="background:#6e1d10;color:#fff;padding:16px 20px;border-radius:8px 8px 0 0;font-size:18px;font-weight:bold">${title}</div>
<div style="background:#fffaf2;border:1px solid #eadbc3;border-top:0;padding:18px 20px;border-radius:0 0 8px 8px;font-size:15px;line-height:1.55">${inner}</div></div>`;

export default {
  async fetch(request) {
    const preflight = preflightResponse(request);
    if (preflight) return preflight;
    if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, { status: 405 });
    try {
      const body = await request.json();
      if (body.website) return jsonResponse({ ok: true, enquiry_ref: "CAB" }); // spam trap field
      const v = validate(body);
      if (v.error) return jsonResponse({ error: v.error }, { status: 400 });
      const d = v.data;

      const { data: row, error } = await supabase.from("cab_enquiries").insert({
        name: d.name, phone: d.phone, email: d.email || null, route: d.route, trip_type: d.trip_type,
        travel_date: d.travel_date, return_date: d.return_date || null, passengers: d.passengers,
        vehicle: d.vehicle, pickup: d.pickup, notes: d.notes || null,
        from_city: d.from_city || null, drop_point: d.drop_point || null
      }).select("enquiry_ref").single();
      if (error) throw error;
      const e = { ...d, enquiry_ref: row.enquiry_ref };

      const owner = process.env.SUPPORT_INBOX_EMAIL || process.env.BREVO_SENDER_EMAIL;
      if (owner) {
        try {
          await brevoSend({
            sender: sender(), to: [{ email: owner }],
            ...(d.email ? { replyTo: { email: d.email, name: d.name } } : {}),
            subject: `New cab enquiry ${e.enquiry_ref}: ${routeLabel(d)}, ${d.travel_date}, ${d.passengers} people`,
            htmlContent: shell("New cab enquiry", `${table(e)}<p style="font-size:14px">Customer: <b>${esc(d.name)}</b><br>Phone / WhatsApp: <b>${esc(d.phone)}</b>${d.email ? `<br>Email: ${esc(d.email)}` : ""}</p>`)
          });
        } catch (err) { console.error("cab owner email failed:", err); }
      }
      if (d.email) {
        try {
          await brevoSend({
            sender: sender(), to: [{ email: d.email, name: d.name }],
            subject: `We got your cab enquiry (${e.enquiry_ref})`,
            htmlContent: shell("Thank you, we got your enquiry", `<p>Namaskaram ${esc(d.name)},</p>
<p>We will check with our cab partners and send you the fare on WhatsApp or by email, usually within 24 hours. Nothing is booked or charged until you confirm the fare.</p>${table(e)}
<p style="font-size:13px;color:#5e4a3c">This is a cab arrangement only. Darshan tickets must be booked by you on TTD's official website.</p>`)
          });
        } catch (err) { console.error("cab ack email failed:", err); }
      }
      return jsonResponse({ ok: true, enquiry_ref: e.enquiry_ref });
    } catch (err) {
      console.error("cab enquiry error:", err);
      return jsonResponse({ error: "Could not send your enquiry. Please try again or email support@ttddarshanautofill.com." }, { status: 500 });
    }
  }
};
