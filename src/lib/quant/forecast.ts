/** Turns an AI's answer into exactly what Metaculus accepts, and scores it once the question is settled. */
export type QuestionType = "binary" | "multiple_choice" | "numeric" | "discrete";
export interface Scale { min: number; max: number; zero: number | null; openLow: boolean; openHigh: boolean; bins: number }
export interface Question {
  id: number; post: number; type: QuestionType; title: string; closes: number;
  background: string; criteria: string; finePrint: string; unit: string;
  options: string[]; scale: Scale | null;
}
export type Forecast = { yes: number } | { options: Record<string, number> } | { cdf: number[] };

const TYPES = ["binary", "multiple_choice", "numeric", "discrete"];
const text = (x: unknown) => (typeof x === "string" ? x : "");

/** Null for kinds that are not supported, such as dates and grouped questions. */
export function readQuestion(post: any): Question | null {
  const q = post?.question;
  if (!q || !TYPES.includes(q.type) || q.status !== "open" || !Number.isInteger(q.id) || !Number.isInteger(post.id)) return null;
  const closes = Date.parse(q.scheduled_close_time);
  if (!Number.isFinite(closes)) return null;
  const s = q.scaling ?? {};
  const counted = q.type === "numeric" || q.type === "discrete";
  const scale: Scale | null = counted ? { min: s.range_min, max: s.range_max, zero: s.zero_point ?? null, openLow: !!q.open_lower_bound, openHigh: !!q.open_upper_bound, bins: q.inbound_outcome_count ?? s.inbound_outcome_count ?? 200 } : null;
  if (scale && !(Number.isFinite(scale.min) && scale.max > scale.min && scale.bins > 1 && (scale.zero == null || scale.zero < scale.min))) return null;
  const options = q.type === "multiple_choice" && Array.isArray(q.options) ? q.options.map(String) : [];
  if (q.type === "multiple_choice" && options.length < 2) return null;
  return { id: q.id, post: post.id, type: q.type, title: text(q.title), closes, background: text(q.description), criteria: text(q.resolution_criteria), finePrint: text(q.fine_print), unit: text(q.unit), options, scale };
}

/** Where a value sits on the question's axis: 0 at the low end, 1 at the high end. */
export function place(s: Scale, value: number): number {
  if (s.zero == null) return (value - s.min) / (s.max - s.min);
  const r = (s.max - s.zero) / (s.min - s.zero);
  const inside = ((Math.max(value, s.zero + 1e-9) - s.min) * (r - 1)) / (s.max - s.min) + 1;
  return Math.log(Math.max(inside, 1e-12)) / Math.log(r);
}

/** The chance of being at or below each point on the axis, from percentiles like {10: 3.2, 50: 4}. Follows Metaculus's own published steps. */
export function cdfFrom(percentiles: Record<string, number>, s: Scale): number[] {
  const points = Object.entries(percentiles).map(([p, v]) => [Number(p) / 100, Number(v)] as [number, number]).sort((a, b) => a[0] - b[0]);
  if (points.length < 3 || points.some(([p, v]) => !(p > 0 && p < 1) || !Number.isFinite(v))) throw new Error("The percentiles were not usable numbers.");
  if (points.some(([, v], i) => i && v < points[i - 1]![1])) throw new Error("The percentiles were out of order.");
  const range = s.max - s.min;
  if (points.every(([, v]) => v < s.min - range / 4 || v > s.max + range / 4)) throw new Error("Every percentile was outside the question's range.");
  const pad = range > 100 ? 1 : range / 100;
  const inside = points.map(([p, v]) => [p, !s.openLow && v <= s.min + pad ? s.min + pad : !s.openHigh && v >= s.max - pad ? s.max - pad : v] as [number, number]);
  const [first, last] = [inside[0]!, inside[inside.length - 1]!];
  if (!s.openLow) inside.unshift([0, s.min]);
  else if (first[1] > s.min) inside.unshift([first[0] / 2, s.min]);
  if (!s.openHigh) inside.push([1, s.max]);
  else if (last[1] < s.max) inside.push([1 - (1 - last[0]) / 2, s.max]);
  // Equal values would be a cliff, so each is nudged apart by almost nothing.
  const at = inside.map(([p, v]) => [place(s, v), p] as [number, number]);
  for (let i = 1; i < at.length; i++) if (at[i]![0] <= at[i - 1]![0]) at[i]![0] = at[i - 1]![0] + 1e-7;
  const raw = Array.from({ length: s.bins + 1 }, (_, i) => {
    const x = i / s.bins;
    if (x <= at[0]![0]) return at[0]![1];
    const j = at.findIndex(([l]) => l >= x);
    if (j < 0) return at[at.length - 1]![1];
    const [[l0, p0], [l1, p1]] = [at[j - 1]!, at[j]!];
    return p0 + ((p1 - p0) * (x - l0)) / (l1 - l0);
  });
  const low = s.openLow ? 0 : raw[0]!;
  const span = (s.openHigh ? 1 : raw[s.bins]!) - low;
  const [scale, lift] = s.openLow && s.openHigh ? [0.988, 0.001] : s.openLow ? [0.989, 0.001] : s.openHigh ? [0.989, 0] : [0.99, 0];
  const lifted = raw.map((p, i) => scale * ((p - low) / span) + 0.01 * (i / s.bins) + lift);
  // No single step may hold more than Metaculus allows.
  const cap = ((0.2 * 200) / s.bins) * 0.95;
  const steps = lifted.slice(1).map((p, i) => p - lifted[i]!);
  const total = lifted[s.bins]! - lifted[0]!;
  const sum = (k: number) => steps.reduce((a, x) => a + Math.min(cap, k * x), 0);
  let [lo, hi] = [1, 1];
  while (sum(hi) < total && hi < 1e6) hi *= 1.2;
  for (let i = 0; i < 100 && hi - lo > 1e-9; i++) { const k = (lo + hi) / 2; if (sum(k) < total) lo = k; else hi = k; }
  const held = steps.map((x) => Math.min(cap, hi * x));
  const fix = total / held.reduce((a, x) => a + x, 0);
  let p = lifted[0]!;
  return [p, ...held.map((x) => (p += x * fix))].map((x) => Math.round(Math.min(1, x) * 1e10) / 1e10);
}

const clamp = (p: number) => Math.min(0.99, Math.max(0.01, p));

/** Reads the last JSON block in the AI's reply. Anything unclear is an error, never a guess. */
export function readAnswer(q: Question, reply: string): { forecast: Forecast; reasons: string; middle: string } {
  const blocks = [...reply.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1]!);
  const raw = blocks.pop() ?? /\{[\s\S]*\}/.exec(reply)?.[0];
  if (!raw) throw new Error("The AI gave no answer in the agreed form.");
  const a = JSON.parse(raw);
  const reasons = text(a.reasons).trim();
  if (reasons.length < 40) throw new Error("The AI gave no reasons.");
  if (q.type === "binary") {
    const yes = Number(a.probability);
    if (!(yes >= 0 && yes <= 1)) throw new Error("The probability was not between 0 and 1.");
    return { forecast: { yes: clamp(yes) }, reasons, middle: `${Math.round(clamp(yes) * 100)}% yes` };
  }
  if (q.type === "multiple_choice") {
    const p = q.options.map((o) => Number(a.options?.[o]));
    if (p.some((x) => !(x >= 0 && x <= 1)) || Math.abs(p.reduce((x, y) => x + y, 0) - 1) > 0.1) throw new Error("The options did not each get a probability, or did not add up to 1.");
    const lifted = p.map((x) => Math.max(0.005, x));
    const sum = lifted.reduce((x, y) => x + y, 0);
    const shares = lifted.map((x) => x / sum);
    const top = shares.indexOf(Math.max(...shares));
    return { forecast: { options: Object.fromEntries(q.options.map((o, i) => [o, shares[i]!])) }, reasons, middle: `${q.options[top]} ${Math.round(shares[top]! * 100)}%` };
  }
  const cdf = cdfFrom(a.percentiles ?? {}, q.scale!);
  return { forecast: { cdf }, reasons, middle: `about ${a.percentiles["50"]}${q.unit ? ` ${q.unit}` : ""}` };
}

export const payload = (id: number, f: Forecast) => ({
  question: id,
  source: "api",
  probability_yes: "yes" in f ? f.yes : null,
  probability_yes_per_category: "options" in f ? f.options : null,
  continuous_cdf: "cdf" in f ? f.cdf : null,
});

/** Points above knowing nothing: 0 for an even guess, 100 for being sure and right. Null when it was cancelled or is unreadable. */
export function points(q: Pick<Question, "type" | "options" | "scale">, f: Forecast, resolution: unknown): number | null {
  const r = String(resolution ?? "");
  if ("yes" in f) return r === "yes" || r === "no" ? 100 * (1 + Math.log2(r === "yes" ? f.yes : 1 - f.yes)) : null;
  if ("options" in f) return r in f.options ? 100 * (1 + Math.log2(f.options[r]!) / Math.log2(q.options.length)) : null;
  const s = q.scale;
  if (!s) return null;
  const n = f.cdf.length - 1;
  const v = r === "below_lower_bound" ? -1 : r === "above_upper_bound" ? 2 : r !== "" && Number.isFinite(Number(r)) ? place(s, Number(r)) : NaN;
  if (Number.isNaN(v)) return null;
  const open = Number(s.openLow) + Number(s.openHigh);
  const [p, even] = v < 0 ? [f.cdf[0]!, 0.05] : v > 1 ? [1 - f.cdf[n]!, 0.05] : (() => { const i = Math.min(n - 1, Math.floor(v * n)); return [f.cdf[i + 1]! - f.cdf[i]!, (1 - 0.05 * open) / n]; })();
  return 50 * Math.log(Math.max(p, 1e-6) / even);
}
