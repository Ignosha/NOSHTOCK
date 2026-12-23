/**
 * Three passes inside one Claude call: the case for a trade, the case against
 * it, and the odds after both. The desk checks the answers itself, so a thin
 * or evasive case against sends the proposal back in the same turn. No extra
 * Claude calls are made.
 */
import { z } from "zod";
import type { Filing } from "../market/sec";

export const RISK_FLAGS = ["earnings_inside_horizon", "share_offering", "wide_spread", "same_bet_as_a_holding", "thesis_already_priced_in"] as const;

export const DebateFields = {
  bull_thesis: z.string().max(1200).describe("The measured case for the entry: quant reading and catalyst, with numbers from tools"),
  invalidation_price: z.number().positive().nullable().describe("BUY: the price below today's that proves the thesis wrong. SELL: null"),
  red_team_check: z.string().max(1200).describe("The strongest case AGAINST this trade: share offerings (S-3, 424B5), earnings dates, spread, overlap with holdings, what is already priced in. Name specifics and numbers"),
  unresolved_risks: z.array(z.enum(RISK_FLAGS)).describe("Risks the red team found that you could not rule out. Any entry here stops a BUY"),
  win_probability: z.number().min(0).max(1).describe("Chance the trade makes money after the red team's objections"),
  reward_to_risk: z.number().positive().max(20).describe("Average gain divided by average loss"),
};
export type Debate = { [K in keyof typeof DebateFields]: z.infer<(typeof DebateFields)[K]> };

/** Smallest Kelly fraction worth trading: below it the edge is inside the noise of the estimate. */
export const MIN_KELLY = 0.05;
export const kelly = (p: number, b: number): number => (b * p - (1 - p)) / b;

const EVASIVE = /\b(no|not any|none|without|zero)\s+(\w+\s+){0,2}(risks?|concerns?|flaws?|objections?|issues?|downsides?)\b|\blooks (good|fine|solid)\b|\bn\/?a\b/i;
const specific = (s: string) => /\d/.test(s) && s.trim().split(/\s+/).length >= 15;

/** Everything wrong with the debate, in words Claude can act on. An empty list means it may go to the gate. */
export function objections(d: Debate, action: string, price: number | null, offerings: Filing[]): string[] {
  if (action !== "BUY") return [];
  const out: string[] = [];
  if (!specific(d.bull_thesis)) out.push("bull_thesis is too thin: give the readings and the catalyst, with numbers.");
  if (d.invalidation_price == null || (price != null && d.invalidation_price >= price)) out.push(`invalidation_price must be below the current price${price == null ? "" : ` of ${price}`}.`);
  if (!specific(d.red_team_check)) out.push("red_team_check is too thin: name a specific risk and a number.");
  else if (EVASIVE.test(d.red_team_check) && d.red_team_check.length < 300) out.push("red_team_check waves the risk away. Argue the other side as if you were short.");
  if (d.bull_thesis.trim() === d.red_team_check.trim()) out.push("red_team_check repeats the thesis.");
  if (d.unresolved_risks.length) out.push(`unresolved risks: ${d.unresolved_risks.join(", ")}. Rule them out with a tool or drop the trade.`);
  if (offerings.length && !/offering|dilut|s-?3|424b|shelf|share sale/i.test(d.red_team_check)) out.push(`red_team_check missed recent SEC filings to sell securities: ${offerings.slice(0, 3).map((f) => `${f.form} on ${f.filed}`).join(", ")}.`);
  const k = kelly(d.win_probability, d.reward_to_risk);
  if (k < MIN_KELLY) out.push(`the edge is too small: ${(d.win_probability * 100).toFixed(0)}% at ${d.reward_to_risk} to 1 is a Kelly fraction of ${k.toFixed(2)}, below ${MIN_KELLY}. Do not raise the numbers to pass; drop the trade.`);
  return out;
}
