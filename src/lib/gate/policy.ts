/**
 * The trading policy: the limits the gate enforces. Versioned — every edit
 * bumps the version and the receipt records the policy hash it was judged
 * under, so a decision can be replayed against the exact rules of its day.
 */
export interface Policy {
  version: number;
  updatedAt: number;
  // portfolio limits
  maxPositionPct: number; // of equity
  maxOrderNotional: number; // USD
  riskPerTradePct: number;
  maxTradesPerDay: number;
  maxDailyLossPct: number; // stop trading for the day beyond this drawdown
  maxOpenPositions: number;
  // entry quality
  minCompositeScore: number; // -100 … 100
  minConviction: number; // analyst conviction 0 … 100
  minPrice: number;
  maxAnnualVol: number;
  // liquidity
  maxAdvParticipation: number;
  maxSpreadBps: number;
  slippageBudgetBps: number;
  // data integrity
  maxQuoteAgeSec: number;
  maxSourceDivergenceBps: number;
  requireSourceAgreement: boolean;
  requireOpenSession: boolean;
  // exits
  stopAtr: number;
  targetAtr: number;
  trailAtr: number;
  // options
  allowOptions: boolean;
  minDte: number;
  maxOptionSpreadPct: number;
  minOpenInterest: number;
  maxOptionsRiskPct: number; // premium at risk per trade, of equity
  // instruments
  allowShort: boolean;
  allowFractional: boolean;
  denylist: string[];
  allowlist: string[]; // empty = any symbol
  // growth plan
  corePct: number; // of equity held in SPY through ups and downs; 0 = off
  moonshotPct: number; // most of equity in one high-risk stock; 0 = off
  cryptoPct: number; // of equity in Bitcoin while its trend is up; 0 = off
  earlyBitcoin: boolean; // also buy Bitcoin above a rising 20-day average, not only above the 100-day
  shortTerm: boolean; // hold for days: Nasdaq dips and Bitcoin through a fund, instead of SPY and coins for months
  swingLeverage: boolean; // dips through the three-times Nasdaq fund
  cryptoFocus: boolean; // crypto first: no moonshots, news buys or stock research
  parkIdle: boolean; // Bitcoin's share waits in SPY, not cash, while its trend is down
  cryptoBreakouts: boolean; // buy five-minute volume jumps; fees made these lose in testing
  maxOrderPct: number; // the order cap follows equity at this share; 0 = the dollar cap stays fixed
  edges: boolean; // arbitrage, lag, tail, spread and incentive orders on Kalshi
  futures: boolean; // trade Kalshi perpetual futures, on paper unless futuresLive
  futuresLive: boolean; // send real futures orders with the person's own Kalshi key
  events: boolean; // predict event contracts, on paper unless eventsLive
  eventsLive: boolean; // send real Kalshi orders with the person's own key
  unprovenLive: boolean; // $1 real Kalshi bets for strategies that have not earned them; only the person turns this on
  newsBuys: boolean; // buy on confirmed good news, through every other rule
  maxPortfolioRiskPct: number; // loss if every stop is hit at once; excludes the core
  earningsBlackoutDays: number; // no new buys this close to an earnings report; 0 = off
  buyWindow: boolean; // automatic stock buys only away from the open and close
  newsGuard: boolean; // sell on severe confirmed news or an abnormal fall
}

export const DEFAULT_POLICY: Policy = {
  version: 1,
  updatedAt: 0,
  maxPositionPct: 0.1,
  maxOrderNotional: 2_500,
  riskPerTradePct: 0.005,
  maxTradesPerDay: 6,
  maxDailyLossPct: 0.02,
  maxOpenPositions: 10,
  minCompositeScore: 25,
  minConviction: 60,
  minPrice: 5,
  maxAnnualVol: 0.9,
  maxAdvParticipation: 0.01,
  maxSpreadBps: 25,
  slippageBudgetBps: 15,
  maxQuoteAgeSec: 120,
  maxSourceDivergenceBps: 30,
  requireSourceAgreement: true,
  requireOpenSession: true,
  stopAtr: 2,
  targetAtr: 4,
  trailAtr: 3,
  allowOptions: false,
  minDte: 14,
  maxOptionSpreadPct: 0.08,
  minOpenInterest: 500,
  maxOptionsRiskPct: 0.01,
  allowShort: false,
  allowFractional: true,
  denylist: [],
  allowlist: [],
  corePct: 0,
  moonshotPct: 0,
  cryptoPct: 0,
  earlyBitcoin: true,
  shortTerm: true,
  swingLeverage: false,
  cryptoFocus: false,
  parkIdle: false,
  cryptoBreakouts: false,
  maxOrderPct: 0,
  edges: true,
  futures: true,
  futuresLive: false,
  events: true,
  eventsLive: false,
  unprovenLive: false,
  newsBuys: false,
  maxPortfolioRiskPct: 0.06,
  earningsBlackoutDays: 3,
  buyWindow: true,
  newsGuard: true,
};

/**
 * Limits that let a very small account (about $5 to $100) reach Robinhood's $1
 * order minimum. They are looser in percentage terms because the dollars are
 * tiny: on $10, about $5 in SPY, up to $2 in one moonshot, $2.50 in one other
 * position, $3 at most per order, and new buys stop after a $1 loss in a day.
 * Every limit is a share of equity, so they grow and shrink with the account.
 */
export const SMALL_ACCOUNT_LIMITS: Partial<Policy> = {
  maxPositionPct: 0.25,
  maxOrderNotional: 3,
  maxSpreadBps: 15,
  riskPerTradePct: 0.02,
  maxTradesPerDay: 12,
  maxDailyLossPct: 0.1,
  maxOpenPositions: 4,
  corePct: 0.5,
  moonshotPct: 0.2,
  cryptoPct: 0.15,
  maxOrderPct: 0.3,
  newsBuys: true,
  maxPortfolioRiskPct: 0.12,
  newsGuard: true,
  allowFractional: true,
  allowOptions: false,
  allowShort: false,
};

/** Crypto first: 70% in Bitcoin while its trend is up and in SPY while it is not, 25% always in SPY, the rest in cash for fees. */
export const CRYPTO_FOCUS: Partial<Policy> = {
  cryptoFocus: true,
  cryptoPct: 0.7,
  parkIdle: true,
  cryptoBreakouts: false,
  corePct: 0.25,
  moonshotPct: 0,
  newsBuys: false,
  maxOrderPct: 0.75,
};

/** Limits for this balance, with crypto as the main strategy. */
export function focusPolicy(p: Policy, equity: number | null): Policy {
  const next = { ...p, ...(equity != null && equity <= 200 ? SMALL_ACCOUNT_LIMITS : {}), ...CRYPTO_FOCUS };
  return { ...next, maxOrderNotional: orderCap(next, equity) };
}

/** The order cap for this much equity. It never falls below $3, which Robinhood's minimum needs. */
export function orderCap(p: Policy, equity: number | null): number {
  if (!(p.maxOrderPct > 0) || !equity || equity <= 0) return p.maxOrderNotional;
  return Math.max(3, Math.round(equity * (p.shortTerm ? Math.max(0.98, p.maxOrderPct) : p.maxOrderPct) * 100) / 100);
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Canonical JSON: keys sorted at every depth, so the same object always hashes the same. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

export const policyHash = (p: Policy) => sha256Hex(canonical(p));
