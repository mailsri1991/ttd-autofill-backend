import { supabase } from "./db.js";

// Daily totals of the steps people reach. Only a step's name comes in, and only a total is kept.
const APP = ["open", "pilgrim", "switch", "plans", "pay", "pass", "fill"];

export function tidySteps(b) {
  const s = b?.steps;
  if (!Array.isArray(s) || !s.length || s.length > APP.length) return null;
  const site = s.length === 1 && s[0] === "download"; // a tap on Download, from our own page
  return site || s.every(x => APP.includes(x)) ? [...new Set(s)] : null;
}

export async function countSteps(steps) {
  const { error } = await supabase.rpc("count_steps", { p_steps: steps.join(",") });
  if (error) throw error;
  return { state: "counted" };
}
