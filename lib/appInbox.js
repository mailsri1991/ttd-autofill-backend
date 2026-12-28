import { jsonResponse } from "./cors.js";
import { countSteps, tidySteps } from "./counts.js";
import { saveReport, tidyReport } from "./report.js";

// What the app sends to /api/report: Help and feedback messages, and which steps were reached.
// vercel.json leads that address to api/feedback.js, because Vercel's plan allows no 13th file in api.
const MOST = 200 * 1024; // letters in some languages take several bytes each
const KINDS = ["steps", "problem", "idea"];

// The extension's feedback has no "kind", so it never comes in here.
export const isFromApp = sent => typeof sent === "object" && sent !== null && KINDS.includes(sent.kind);

export async function appInbox(sent, size) {
  try {
    if (size > MOST) return jsonResponse({ error: "Too long." }, { status: 413 });
    if (sent.kind === "steps") {
      const steps = tidySteps(sent);
      return steps ? jsonResponse(await countSteps(steps)) : jsonResponse({ error: "Not a step." }, { status: 400 });
    }
    let report = null;
    try { report = tidyReport(sent); } catch { /* not ours */ }
    if (!report) return jsonResponse({ error: "Please check the message and contact." }, { status: 400 });
    return jsonResponse(await saveReport(report));
  } catch (err) {
    console.error("report error:", err.message);
    return jsonResponse({ error: "Could not save the message." }, { status: 500 });
  }
}
