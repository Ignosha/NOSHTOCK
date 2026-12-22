export const ANTHROPIC_KEY = "anthropic.api_key";

/** Research with web search can take minutes; brief overloads and rate limits are retried. */
export const API_CLIENT = { maxRetries: 2, timeout: 600_000 } as const;

/** Says what went wrong with Claude and what to do about it. */
export function explainClaude(e: unknown): Error {
  const err = e as { status?: number; message?: string; name?: string };
  const m = String(err?.message ?? e);
  const say = (text: string) => new Error(text);
  if (/credit balance/i.test(m)) return say("Your Anthropic API key has no credit. Switch to Your Claude account or Free AI in Settings → Nosh X engine; neither uses an API key.");
  if (err?.status === 401) return say("Anthropic rejected the API key. Replace it, or switch to Your Claude account in Settings → Nosh X engine.");
  if (err?.status === 403 || err?.status === 404) return say("This API key cannot use the chosen model. Pick another model in Settings → Nosh X engine.");
  if (err?.status === 429) return say("Anthropic's rate limit was reached. Wait a few minutes, or turn on the free AI backup.");
  if (err?.status === 529 || (err?.status ?? 0) >= 500) return say("Anthropic is overloaded or down right now. Try again shortly.");
  if (/timed? ?out/i.test(m)) return say("Claude took too long to answer. Try fewer stocks per cycle or a lower effort.");
  if (/could not start|os error 2/i.test(m)) return say("Claude Code is not installed on this Mac. Install it, run claude once to sign in, then use Test my Claude account in Settings.");
  if (/not logged in|\/login|invalid authentication|oauth token/i.test(m)) return say("Claude Code is not signed in. Open Terminal, run claude, sign in, then try again.");
  if (/usage limit|limit reached/i.test(m)) return say("Your Claude plan's limit is reached for now. Turn on the free AI backup, or wait for the reset.");
  if (/^connection error|failed to fetch|error sending request/i.test(m)) return say("Could not reach Anthropic. Check your internet connection.");
  return e instanceof Error ? e : say(m);
}

/** Keep recent turns, starting at something the person typed: a history that opens on a tool result is rejected. */
export function trimHistory<T extends { role: string; content?: unknown }>(messages: T[], max = 40): T[] {
  const start = Math.max(0, messages.length - max);
  const i = messages.findIndex((m, k) => k >= start && m.role === "user" && typeof m.content === "string");
  return i < 0 ? [] : messages.slice(i);
}
