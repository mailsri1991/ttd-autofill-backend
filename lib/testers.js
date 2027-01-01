import { createHmac, randomBytes } from "node:crypto";
import { supabase } from "./db.js";
import { jsonResponse } from "./cors.js";
import { generateLicenseKey } from "./fulfillOrder.js";

// Testers for the Android app, from sign-up to day 14. All limits are in the database (testers.sql).
//   GET  /api/merch?action=testers&step=open            is there room? (the strip on the site asks this)
//   POST ...&step=join    { gmail, phone, agree }       saves the sign-up, makes a free pass, sends email 1
//   GET  ...&step=go&to=group|app&t=                    notes the tap, then opens Google's page
//   POST ...&step=answer  { t, worked, better }         the two questions
//   GET, then POST ...&step=stop&t=                     no more emails
// daily() runs with the check that already runs every morning.
const SITE = "https://www.ttddarshanautofill.com";
const API = "https://ttd-autofill-backend.vercel.app/api/merch?action=testers";
const GOOGLE = {
  group: "https://groups.google.com/g/ttd-quickfill-app-testers",
  app: "https://play.google.com/apps/testing/com.darshanquickfill.app"
};

const esc = t => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const text = (v, max) => (typeof v === "string" ? v : "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim().slice(0, max).toWellFormed();
const TOKEN = /^[0-9a-f]{32}$/;
const DAY = 864e5;

async function call(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

// gmail: the address as typed. same: without dots and +words, since Google treats those as one address.
export function tidyGmail(v) {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "", m = s.match(/^([a-z0-9][a-z0-9.+_-]{0,80})@(gmail|googlemail)\.com$/);
  const name = m && m[1].split("+")[0].replace(/\./g, "");
  return name ? { gmail: s, same: `${name}@gmail.com` } : null;
}

async function join(request) {
  const raw = await request.text();
  if (raw.length > 2000) return jsonResponse({ error: "Too long." }, { status: 413 });
  let b; try { b = JSON.parse(raw) || {}; } catch { b = {}; }
  if (b.website) return jsonResponse({ state: "in", token: randomBytes(16).toString("hex") }); // only a robot fills this hidden box
  const who = tidyGmail(b.gmail), phone = text(b.phone, 60);
  if (!who) return jsonResponse({ error: "gmail" }, { status: 400 });
  if (phone.length < 2) return jsonResponse({ error: "phone" }, { status: 400 });
  if (b.agree !== true) return jsonResponse({ error: "agree" }, { status: 400 });
  const from = (request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for") || "none").split(",")[0].trim();
  const via = createHmac("sha256", process.env.SUPABASE_SERVICE_KEY || "none").update(`testers|${from}`).digest("hex").slice(0, 24);
  const t = await call("tester_join", { p_email: who.gmail, p_gmail: who.same, p_phone: phone, p_token: randomBytes(16).toString("hex"), p_key: generateLicenseKey(), p_via: via });
  if (t.state === "full" || t.state === "wait") return jsonResponse({ state: t.state });
  if (t.send) await sendMail(1, t); // if it fails, the morning check sends it again
  return jsonResponse({ state: "in", token: t.token }); // the same answer for a new and a known Gmail; the pass itself goes only by email
}

async function go(url) {
  const to = url.searchParams.get("to") === "group" ? "group" : "app", t = url.searchParams.get("t") || "";
  if (TOKEN.test(t)) try { await call("tester_tap", { p_token: t, p_to: to }); } catch (err) { console.error("tester tap:", err.message); }
  return new Response(null, { status: 302, headers: { Location: GOOGLE[to], "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

async function answer(request) {
  const raw = await request.text();
  if (raw.length > 8000) return jsonResponse({ error: "Too long." }, { status: 413 });
  let b; try { b = JSON.parse(raw) || {}; } catch { b = {}; }
  const worked = ["yes", "no", "not_tried"].includes(b.worked) ? b.worked : "", better = text(b.better, 1000);
  if (!TOKEN.test(String(b.t)) || (!worked && !better)) return jsonResponse({ error: "empty" }, { status: 400 });
  return jsonResponse({ ok: !!(await call("tester_answer", { p_token: b.t, p_worked: worked, p_better: better })) });
}

// Mail programs open links by themselves to check them, so stopping takes a tap on a button.
async function stop(request, url) {
  const t = url.searchParams.get("t") || "", ok = TOKEN.test(t);
  let words = "This link isn't right. Please email support@ttddarshanautofill.com and we'll stop the emails.", button = "";
  if (ok && request.method === "POST") { await call("tester_stop", { p_token: t }); words = "Done. We won't send you any more emails about the test."; }
  else if (ok) { words = "Stop all emails about the app test?"; button = `<form method="post"><button style="background:#c9481a;color:#fff;border:0;border-radius:99px;font:700 16px Arial;padding:12px 26px">Stop the emails</button></form>`; }
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Emails about the test</title><body style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;color:#2b2118;text-align:center"><h2 style="color:#6e1d10">TTD Darshan Quickfill</h2><p>${words}</p>${button}<p><a href="${SITE}" style="color:#b5541c">Back to the website</a></p></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

// The emails: 1 at sign-up, 2 the morning after (get the app; t.get says which one) or help on day 2, 3 on day 7, 4 on day 14, 5 turn on your pass. Who gets which: tester_due() in the database.
const daysTo = iso => Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / DAY));
const days = n => `${n} more day${n === 1 ? "" : "s"}`;
const keyBox = key => `<p style="font-size:19px;font-weight:bold;letter-spacing:1px;background:#fdf6ea;border:1px dashed #c9962e;border-radius:8px;padding:11px 14px;margin:4px 0 14px;text-align:center">${esc(key)}</p>`;
const button = (href, words) => `<p style="margin:16px 0"><a href="${esc(href)}" style="display:inline-block;background:#c9481a;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 28px;border-radius:999px">${words}</a></p>`;
const p = words => `<p style="margin:0 0 12px">${words}</p>`;
const link = (href, words) => `<a href="${esc(href)}" style="color:#b5451b;font-weight:bold">${words}</a>`;

// A path of steps: a circle with its number, joined by a dotted line, and the words beside it. Pictures are on the website; with pictures off the number shows instead.
const PICS = `${SITE}/email-pictures`;
const path = steps => `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:6px 0 0">` + steps.map(([pic, title, words, more = ""], i) => {
  const last = i === steps.length - 1, gap = last ? 8 : 20;
  return `<tr><td width="72" valign="top" style="width:72px;padding:0 0 ${last ? 0 : 6}px${last ? "" : `;background:url(${PICS}/dots.png) repeat-y left top;background-size:72px 11px`}"><img src="${PICS}/${i + 1}-${pic}.png" width="72" height="70" alt="${i + 1}" style="display:block;width:72px;height:70px;border:0;color:#c9481a;font-size:22px;font-weight:bold;text-align:center"></td><td valign="top" style="padding:0 0 ${gap}px 8px"><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#ffffff;border:1px solid #eadbc3;border-radius:14px"><tr><td style="padding:12px 13px;font-size:15px;line-height:1.45;color:#2b1a12"><div style="font-size:17px;font-weight:bold;line-height:1.25;color:#6e1d10;margin:0 0 3px">${title}</div>${words}${more}</td></tr></table></td></tr>`;
}).join("") + `</table>`;
const wide = (href, words, light) => `<a href="${esc(href)}" style="display:block;margin:10px 0 0;background:${light ? "#ffffff" : "#c9481a"};border:2px solid #c9481a;border-radius:999px;color:${light ? "#b23c12" : "#ffffff"};font-size:15px;font-weight:bold;line-height:1.3;padding:10px 6px;text-align:center;text-decoration:none">${words}</a>`;
const pill = (style, words) => `<div style="border-radius:9px;font-weight:bold;font-size:14px;line-height:1.3;text-align:center;${style}">${words}</div>`;
const box = inside => `<div style="background:#fdf6ea;border-radius:10px;padding:10px;margin:10px 0 0">${inside}</div>`;
const notPay = box(pill("background:#d9ccd0;color:#5f4c52;padding:7px 6px", `<s>Pay &#8377;299</s> &nbsp;<span style="color:#a3260d">&#10005;</span>`) + pill("border:3px solid #1a7a3c;color:#7a1230;background:#ffffff;padding:5px 6px;margin:8px 0 0", "I have a pass"));
const smallKey = key => `<div style="border:1px dashed #c9962e;border-radius:9px;background:#fdf6ea;font-size:15px;font-weight:bold;line-height:1.3;text-align:center;padding:10px 4px;margin:10px 0 0">${esc(key)}</div>`;

export function mailFor(n, t) {
  const group = `${API}&step=go&to=group&t=${t.token}`, app = `${API}&step=go&to=app&t=${t.token}`, stopUrl = `${API}&step=stop&t=${t.token}`;
  const tell = `${SITE}/test-answers.html#${n === 4 ? "last" : "day7"}-${t.token}`, left = daysTo(t.expires_at);
  const passLine = left >= 30 ? "Your free pass lasts 30 days from today." : `Your free pass lasts ${days(left)}.`;
  const help = {
    subject: "Need a hand with the app?",
    html: p("Namaste, your free pass is waiting. Most people get stuck at one of these:") + `<ul style="margin:0 0 12px;padding-left:22px"><li style="margin:7px 0">${link(group, "Join the group")} first, then ${link(app, "Get the app")}.</li><li style="margin:7px 0">Use the same Gmail in both, the one your Play Store uses.</li><li style="margin:7px 0">In the app, tap <b>I have a pass</b> and enter your key:</li></ul>` + keyBox(t.key) + p("Still stuck? Reply to this email and we'll help."),
    text: `Namaste, your free pass is waiting. Most people get stuck at one of these:\n\n- Join the group first: ${group}\n  Then get the app: ${app}\n- Use the same Gmail in both, the one your Play Store uses.\n- In the app, tap I have a pass and enter your key: ${t.key}\n\nStill stuck? Reply to this email and we'll help.`
  };
  // For those who haven't tapped Get the app ("app"), or not even Join the group ("group": one more step on top). The boxes that look like Google's buttons open the same page.
  const look = inside => `<a href="${esc(app)}" style="display:block;color:#1a73e8;text-decoration:none">${box(inside)}</a>`, first = t.get === "group";
  const getMail = {
    subject: "You're almost in: get the app",
    html: p(`Namaste, ${first ? "the app is ready for you." : "thank you for joining our group. The app is ready for you."} Open this email on your Android phone.`) + path([
      ...(first ? [["group", "Join the group", "Google gives the app only to group members.", wide(group, "Join the group")]] : []),
      ["get", "Open the app page", "Use the same Gmail you joined the group with.", wide(app, "Get the app")],
      ["group", "Tap Become a tester", "Google shows this blue button.", look(pill("background:#1a73e8;color:#ffffff;border-radius:6px;padding:9px 6px", "Become a tester"))],
      ["get", "Install it", "Tap the Google Play link on that page, then <b>Install</b>.", look(`<div style="font-size:14px;line-height:1.3;text-align:center;text-decoration:underline">download it on Google Play</div>` + pill("background:#01875f;color:#ffffff;border-radius:999px;padding:9px 6px;margin:9px 0 0", "Install"))],
      ["key", "Turn on your free pass", "Open the app. Tap <b>Get your pass</b>, then <b>I have a pass</b>. Not Pay.", smallKey(t.key)]
    ]) + `<p style="margin:12px 0 8px;font-size:14px;color:#5e4a3c">Page says the app isn't available? ${link(group, "Join the group")} again with this Gmail, wait a few minutes and try once more.</p><p style="margin:0;font-size:14px;color:#5e4a3c">Need help? Just reply to this email.</p>`,
    text: `Namaste, ${first ? "the app is ready for you." : "thank you for joining our group. The app is ready for you."} Open this email on your Android phone.\n\n` + [
      ...(first ? [`Join the group. Google gives the app only to group members.\n${group}`] : []),
      `Open the app page. Use the same Gmail you joined the group with.\n${app}`,
      "Tap Become a tester. Google shows this blue button.",
      "Install it. Tap the Google Play link on that page, then Install.",
      `Turn on your free pass. Open the app. Tap Get your pass, then I have a pass. Not Pay. Your key:\n${t.key}`
    ].map((s, i) => `${i + 1}. ${s}`).join("\n\n") + `\n\nPage says the app isn't available? Join the group again with this Gmail, wait a few minutes and try once more: ${group}\n\nNeed help? Just reply to this email.`
  };
  // For those who tapped both but whose pass isn't on. The key stands after the #, so our website never receives it.
  const onUrl = `${SITE}/app/pass#${t.key}`, yes = `${SITE}/test-answers.html#yes-${t.token}`, no = `${SITE}/test-answers.html#no-${t.token}`;
  const passMail = {
    subject: "Your free pass is ready to turn on",
    html: p("Namaste, one small step is left. Open this email on your Android phone.") + path([
      ["key", "Turn on your free pass", "Then tap <b>Open the app</b>. Nothing to type or pay.", wide(onUrl, "Turn on my pass") + box(`<div style="color:#1a7a3c;font-weight:bold;font-size:14px;line-height:1.3;text-align:center"><span style="color:#5e4a3c;font-weight:normal">You'll see:</span> &#10003; Your pass is on</div>`)],
      ["pilgrim", "Save one pilgrim", "Already done? Go to step 3. If the app asks, switch on Fill."],
      ["fill", "See it fill in TTD's app", "Open any booking up to the pilgrim page. Tap the <b>Name</b> box, then <b>Fill</b>. No need to book.", box(`<div style="font-size:13px;line-height:1.3;color:#5e4a3c;border-bottom:2px solid #5d3a9b;padding:0 0 16px">Name <span style="color:#c00000">*</span></div>` + pill("background:#7a1230;color:#ffffff;padding:9px 4px;margin:7px 0 0", "&#9889; Fill name and age"))],
      ["tell", "Did it fill?", "Tell us Yes or No.", `<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td width="50%" style="padding:0 4px 0 0">${wide(yes, "Yes", true)}</td><td width="50%" style="padding:0 0 0 4px">${wide(no, "No", true)}</td></tr></table>`]
    ]) + `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:12px 0 14px;background:#ffffff;border:1px solid #eadbc3;border-radius:14px"><tr><td style="padding:13px;font-size:15px;line-height:1.45;color:#2b1a12"><div style="font-size:16px;font-weight:bold;color:#6e1d10;margin:0 0 3px">Button didn't work?</div>In the app, tap <b>Get your pass</b>, then <b>I have a pass</b>. Not Pay.${notPay}<div style="margin:10px 0 0">Your key:</div>${smallKey(t.key)}</td></tr></table>`
      + `<p style="margin:0;font-size:14px;color:#5e4a3c">App not installed yet? ${link(group, "Join the group")}, then ${link(app, "Get the app")}.</p>`,
    text: `Namaste, one small step is left. Open this email on your Android phone.\n\n1. Turn on your free pass. Open this page, then tap Open the app. Nothing to type or pay.\n${onUrl}\n\n2. Save one pilgrim. Already done? Go to step 3. If the app asks, switch on Fill.\n\n3. See it fill in TTD's app. Open any booking up to the pilgrim page. Tap the Name box, then Fill. No need to book.\n\n4. Did it fill?\nYes: ${yes}\nNo: ${no}\n\nButton didn't work? In the app, tap Get your pass, then I have a pass. Not Pay. Your key: ${t.key}\n\nApp not installed yet? Join the group: ${group}\nThen get the app: ${app}`
  };
  const m = {
    1: {
      subject: "Your free pass and how to install the app",
      html: p("Namaste, thank you for helping us test. Five small steps, nothing to pay.") + p("Use the same Gmail for steps 1 and 2.") + path([
        ["group", "Join the group", "Google gives the app only to group members.", wide(group, "Join the group")],
        ["get", "Get the app", "Tap <b>Become a tester</b>, then install.", wide(app, "Get the app", true)],
        ["pilgrim", "Save one pilgrim", "Then switch on Fill."],
        ["key", "Use your free key", "Don't tap Pay. Tap <b>I have a pass</b>.", notPay + smallKey(t.key)],
        ["fill", "Try Fill in TTD's app", "Tap a Name box, then Fill. No need to book."]
      ]) + `<p style="margin:12px 0 0;font-size:14px;color:#5e4a3c">Please keep the app for 14 days and open it now and then. If something doesn't work, reply to this email. ${passLine}</p>`,
      text: `Namaste, thank you for helping us test. Five small steps, nothing to pay.\nUse the same Gmail for steps 1 and 2.\n\n1. Join the group. Google gives the app only to group members.\n${group}\n\n2. Get the app. Tap Become a tester, then install.\n${app}\n\n3. Save one pilgrim. Then switch on Fill.\n\n4. Use your free key. Don't tap Pay. Tap I have a pass.\n${t.key}\n\n5. Try Fill in TTD's app. Tap a Name box, then Fill. No need to book.\n\nPlease keep the app for 14 days and open it now and then. If something doesn't work, reply to this email.\n${passLine}`
    },
    2: t.get ? getMail : help,
    5: passMail,
    3: {
      subject: "How is the app so far?",
      html: p("Namaste, two quick questions about the app. It takes a minute.") + button(tell, "Answer") + p("Please keep the app for 7 more days."),
      text: `Namaste, two quick questions about the app. It takes a minute.\n\nAnswer: ${tell}\n\nPlease keep the app for 7 more days.`
    },
    4: {
      subject: "Thank you, your 14 days are done",
      html: p("Namaste, you've helped us get the app ready for other devotees.") + p(`Your free pass stays on for <b>${days(left)}</b>. Please keep the app until then if you can. It helps us finish the test.`) + p("Anything we should fix before it opens to everyone?") + button(tell, "Tell us") + `<p style="margin:0">With thanks,<br>TTD Darshan Quickfill</p>`,
      text: `Namaste, you've helped us get the app ready for other devotees.\n\nYour free pass stays on for ${days(left)}. Please keep the app until then if you can. It helps us finish the test.\n\nAnything we should fix before it opens to everyone?\nTell us: ${tell}\n\nWith thanks,\nTTD Darshan Quickfill`
    }
  }[n];
  // Not installed yet: days 7 and 14 remind in place of the questions, each in its own short words.
  if (n === 3 && t.on === false) {
    m.subject = "Your app is ready to install";
    m.html = p("Namaste, we saved your place in the test. Installing takes two taps:") + button(group, "1. Join the group") + button(app, "2. Get the app") + p(`Then enter your key: <b>${esc(t.key)}</b>`);
    m.text = `Namaste, we saved your place in the test. Installing takes two taps:\n\n1. Join the group: ${group}\n2. Get the app: ${app}\n\nThen enter your key: ${t.key}`;
  }
  if (n === 4 && t.on === false) {
    m.subject = "Last call for the app test";
    m.html = p(`Namaste, your free pass still has <b>${days(left)}</b>, and we'd love your help before the app opens to everyone.`) + button(app, "Get the app") + p(`Not in the group yet? ${link(group, "Join it first")}. Your key is in our first email.`) + `<p style="margin:0">Changed your mind? That's fine. We won't remind you again.</p>`;
    m.text = `Namaste, your free pass still has ${days(left)}, and we'd love your help before the app opens to everyone.\n\nGet the app: ${app}\nNot in the group yet? Join it first: ${group}\nYour key is in our first email.\n\nChanged your mind? That's fine. We won't remind you again.`;
  }
  const steps = n === 1 || n === 5 || (n === 2 && !!t.get); // the emails with the path: cream inside, and less room at the sides
  return {
    subject: m.subject, stopUrl,
    html: `<div style="margin:0;padding:${steps ? "14px 6px" : "24px 12px"};background:#f6f1ea;font-family:Arial,Helvetica,sans-serif"><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #eadbc3;border-radius:12px"><tr><td style="background:#6e1d10;border-radius:12px 12px 0 0;padding:16px 24px;color:#ffffff;font-size:15px;font-weight:bold">TTD Darshan Quickfill</td></tr><tr><td style="padding:${steps ? "18px 12px" : "22px 24px"};${steps ? "background:#fdf6ea;" : ""}color:#2b2118;font-size:15px;line-height:1.55">${m.html}</td></tr><tr><td style="padding:14px 24px;border-top:1px solid #eadbc3;font-size:12px;color:#7a6a58;line-height:1.5">You're getting this because you signed up to test our Android app. ${link(stopUrl, "Stop these emails")}</td></tr></table></div>`,
    text: `${m.text}\n\nYou're getting this because you signed up to test our Android app.\nStop these emails: ${stopUrl}`
  };
}

async function brevo(body) {
  if (!process.env.BREVO_API_KEY) { console.warn("BREVO_API_KEY not set, tester email not sent"); return false; }
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || "TTD Darshan Quickfill" }, ...body }),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return true;
}

async function sendMail(n, t) {
  try {
    const m = mailFor(n, t);
    const sent = await brevo({ replyTo: { email: "support@ttddarshanautofill.com" }, to: [{ email: t.email }], subject: m.subject, htmlContent: m.html, textContent: m.text, headers: { "List-Unsubscribe": `<${m.stopUrl}>` } });
    if (sent) await call("tester_mailed", { p_token: t.token, p_n: n });
    return sent;
  } catch (err) { console.error(`tester email ${n} failed:`, err.message); return false; }
}

// Every morning: the emails that are due, the note at 12 and 20 passes, and deleting after the test.
export async function daily() {
  const due = await call("tester_due", {});
  let sent = 0;
  for (let i = 0; i < due.length; i += 5) sent += (await Promise.all(due.slice(i, i + 5).map(t => sendMail(t.n, t)))).filter(Boolean).length;
  const news = await call("tester_news", {}), owner = process.env.SUPPORT_INBOX_EMAIL || process.env.BREVO_SENDER_EMAIL;
  if (news.tell && owner) {
    const words = `${news.passes_on} testers have turned on their free pass, out of ${news.signed} sign-ups. Play Console shows how many joined Google's test, and that is the count Google goes by.`;
    try { if (await brevo({ to: [{ email: owner }], subject: `App test: ${news.passes_on} testers are in`, htmlContent: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#2b2118">${p(words)}</div>`, textContent: words })) await call("tester_told", { p_n: news.tell }); }
    catch (err) { console.error("tester note failed:", err.message); }
  }
  return { due: due.length, sent, told: news.tell, cleared: await call("tester_clear", {}) };
}

export default {
  async fetch(request) {
    const url = new URL(request.url), step = url.searchParams.get("step"), post = request.method === "POST";
    try {
      if (step === "open" && !post) return jsonResponse({ open: !!(await call("tester_open", {})) }, { headers: { "Cache-Control": "public, max-age=60, s-maxage=60" } });
      if (step === "join" && post) return await join(request);
      if (step === "go" && !post) return await go(url);
      if (step === "answer" && post) return await answer(request);
      if (step === "stop") return await stop(request, url);
      return jsonResponse({ error: "Unknown step." }, { status: 400 });
    } catch (err) {
      console.error("testers error:", err.message);
      return jsonResponse({ error: "Something went wrong." }, { status: 500 });
    }
  }
};
