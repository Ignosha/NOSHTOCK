/** Desk settings and small persistent state (non-secret; secrets live in the OS keychain). */
import { DEFAULT_HELD, type HeldLimits } from "./agent/heldOrders";
import { DEFAULT_POLICY, type Policy } from "./gate/policy";

export type Autonomy = "observe" | "propose" | "autopilot";
export type Venue = "paper" | "robinhood";
export type Engine = "api" | "cli" | "local";

export interface Settings {
  engine: Engine;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh";
  cliPath: string;
  /** Free model for the "local" engine and the helper: "opencode/…" or an Ollama name. */
  localModel: string;
  /** Free AI reviews every buy, and takes over the research if Claude fails. */
  localHelper: boolean;
  /** If no AI answers, let the free rules take the cycle. */
  rulesBackup: boolean;
  secContact: string;
  venue: Venue;
  autonomy: Autonomy;
  watchlist: string[];
  cycleMinutes: number;
  rhAccount: string;
  rhRhsAccount: string;
  theme: "dark" | "light";
  maxResearchPerCycle: number;
  universe: "market" | "watchlist";
  minAdvDollars: number;
  sweepEtfs: boolean;
  /** Who runs autopilot cycles: Nosh X as an agent with the desk tools, the fixed research pipeline, or the free rules (no AI, no usage). */
  driver: "noshx" | "pipeline" | "rules";
  /** Install new versions without asking, when nothing is trading. */
  autoUpdate: boolean;
  /** Claude chats on this account may read this app, pause it and suggest trades. */
  chatLink: boolean;
  /** Where phone messages go; empty while the phone link is off. */
  phoneTopic: string;
  /** What Autopilot does with its own buys that the gate put on HOLD. */
  held: HeldLimits;
  /** Forecast the open questions in Metaculus's bot contests with Claude. */
  forecasts: boolean;
  /** Send those forecasts with the person's own bot token. Off: practice only. */
  forecastPost: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  engine: "cli",
  model: "claude-opus-5-5",
  effort: "high",
  cliPath: "",
  localModel: "",
  localHelper: false,
  rulesBackup: false,
  secContact: "",
  venue: "paper",
  autonomy: "propose",
  watchlist: ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "SPY", "QQQ"],
  cycleMinutes: 30,
  rhAccount: "",
  rhRhsAccount: "",
  theme: "dark",
  maxResearchPerCycle: 3,
  universe: "market",
  minAdvDollars: 20_000_000,
  sweepEtfs: true,
  driver: "noshx",
  autoUpdate: true,
  chatLink: true,
  phoneTopic: "",
  held: DEFAULT_HELD,
  forecasts: true,
  forecastPost: false,
};

const K = {
  settings: "noshtock.settings",
  policy: "noshtock.policy",
  kill: "noshtock.killSwitch",
  day: "noshtock.day",
  snapshots: "noshtock.equitySnapshots",
  session: "noshtock.session",
  owner: "noshtock.owner",
  dayStart: "noshtock.dayStart",
  funds: "noshtock.lastFunds",
  bench: "noshtock.bench",
  report: "noshtock.lastReport",
};

/** How the person entered the desk. Robinhood sign-in happens on Robinhood's own page (OAuth); the desk never sees a password. */
export type Session = { via: "robinhood" | "paper"; at: number } | null;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Settings after a Robinhood sign-in. The same account keeps its venue and
 * autonomy. A different login never inherits the old account, and a list that
 * could not be read keeps the choice but drops to Paper until it is confirmed.
 */
export function settingsAfterLogin(s: Settings, eligible: string[] | null): Settings {
  if (s.rhAccount && eligible?.includes(s.rhAccount)) return s;
  const paper: Settings = { ...s, venue: "paper", autonomy: "observe", held: { ...DEFAULT_HELD, ...s.held, mode: "off" } };
  return eligible ? { ...paper, rhAccount: "", rhRhsAccount: "" } : paper;
}

/** What the owner told the app, on top of its rules. */
export interface Owner {
  /** No buying before this time. */
  pausedUntil: number;
  /** Holdings the app never sells by itself. */
  keep: string[];
}

export const store = {
  dayStart: (): { day: string; total: number; stopped: boolean } | null => { const d = read(K.dayStart, { day: "", total: 0, stopped: false }); return d.day ? d : null; },
  saveDayStart: (d: { day: string; total: number; stopped: boolean }) => localStorage.setItem(K.dayStart, JSON.stringify(d)),
  /** Units of SPY the same money would have bought. */
  bench: (): { since: number; units: number; put: number } | null => { const b = read(K.bench, { since: 0, units: 0, put: 0 }); return b.units > 0 ? b : null; },
  saveBench: (b: { since: number; units: number; put: number }) => localStorage.setItem(K.bench, JSON.stringify(b)),
  lastFunds: (): { cash: number; equity: number; held: string } | null => { const f = read(K.funds, { cash: NaN, equity: 0, held: "" }); return Number.isFinite(f.cash) ? f : null; },
  saveLastFunds: (a: { cash: number | null; equity: number | null; positions: { symbol: string; quantity: number }[] }) => {
    if (a.cash != null && a.equity != null) localStorage.setItem(K.funds, JSON.stringify({ cash: a.cash, equity: a.equity, held: a.positions.map((p) => `${p.symbol}:${p.quantity}`).sort().join("|") }));
  },
  lastReport: (): string => localStorage.getItem(K.report) ?? "",
  saveLastReport: (day: string) => localStorage.setItem(K.report, day),
  owner: (): Owner => read(K.owner, { pausedUntil: 0, keep: [] as string[] }),
  saveOwner: (o: Owner) => localStorage.setItem(K.owner, JSON.stringify(o)),
  keep(symbol: string, on: boolean) {
    const o = store.owner();
    const rest = o.keep.filter((x) => x !== symbol);
    store.saveOwner({ ...o, keep: on ? [...rest, symbol] : rest });
  },
  buyingPaused: (): boolean => store.owner().pausedUntil > Date.now(),
  session(): Session {
    try {
      return JSON.parse(localStorage.getItem(K.session) ?? "null");
    } catch {
      return null;
    }
  },
  setSession(s: Session) {
    if (s) localStorage.setItem(K.session, JSON.stringify(s));
    else localStorage.removeItem(K.session);
    window.dispatchEvent(new Event("noshtock:session"));
  },
  settings: (): Settings => read(K.settings, DEFAULT_SETTINGS),
  saveSettings(s: Settings) {
    localStorage.setItem(K.settings, JSON.stringify(s));
    window.dispatchEvent(new Event("noshtock:settings"));
  },
  policy: (): Policy => read(K.policy, DEFAULT_POLICY),
  savePolicy(p: Policy): Policy {
    const next = { ...p, version: store.policy().version + 1, updatedAt: Date.now() };
    localStorage.setItem(K.policy, JSON.stringify(next));
    window.dispatchEvent(new Event("noshtock:policy"));
    return next;
  },
  /** The person started Autopilot and has not stopped it, so it resumes when the app reopens. */
  autopilotOn: (): boolean => localStorage.getItem("noshtock.autopilotOn") === "1",
  setAutopilotOn: (on: boolean) => localStorage.setItem("noshtock.autopilotOn", on ? "1" : "0"),
  /** The last Claude account test passed. */
  claudeOk: (): boolean => localStorage.getItem("noshtock.claudeOk") === "1",
  setClaudeOk: (on: boolean) => localStorage.setItem("noshtock.claudeOk", on ? "1" : "0"),
  killSwitch: (): boolean => localStorage.getItem(K.kill) === "1",
  setKillSwitch(on: boolean) {
    localStorage.setItem(K.kill, on ? "1" : "0");
    window.dispatchEvent(new Event("noshtock:kill"));
  },
  /** Per-day counters: equity at the first reading of the day and trades sent. */
  accountScope(s: Settings): string {
    return s.venue === "paper" ? "paper" : JSON.stringify(["robinhood", s.rhAccount, s.rhRhsAccount]);
  },
  day(scope: string): { date: string; startEquity: number | null; trades: number } {
    const today = new Date().toISOString().slice(0, 10);
    const d = read(K.day + '.' + scope, { date: today, startEquity: null as number | null, trades: 0 });
    return d.date === today ? d : { date: today, startEquity: null, trades: 0 };
  },
  saveDay(scope: string, d: { date: string; startEquity: number | null; trades: number }) {
    localStorage.setItem(K.day + '.' + scope, JSON.stringify(d));
  },
  snapshots(): { t: number; equity: number; venue: Venue | "combined" }[] {
    try {
      const rows = JSON.parse(localStorage.getItem(K.snapshots) ?? "[]");
      return Array.isArray(rows) ? rows.filter(r => r && Number.isFinite(r.t) && Number.isFinite(r.equity)) : [];
    } catch {
      return [];
    }
  },
  addSnapshot(equity: number, venue: Venue | "combined") {
    const s = store.snapshots();
    const last = s.findLast((x) => x.venue === venue);
    if (last && Date.now() - last.t < 60_000) return;
    s.push({ t: Date.now(), equity, venue });
    localStorage.setItem(K.snapshots, JSON.stringify(s.slice(-5000)));
  },
};
