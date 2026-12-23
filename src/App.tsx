import Lab from "./pages/Lab";
import { startRadar } from "./lib/newsRadar";
import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDesktop, notify } from "./lib/native";
import { isHostedPreview } from "./lib/preview";
import { search } from "./lib/market/yahoo";
import { store } from "./lib/settings";
import { robinhood } from "./lib/broker/robinhood";
import { autopilot } from "./lib/agent/autopilot";
import { Scramble, fmt, tone, useAsync, useTick } from "./components/ui";
import { getQuotes } from "./lib/market/yahoo";
import Login from "./pages/Login";
import Home from "./pages/Home";
import Market from "./pages/Market";
import SymbolPage from "./pages/Symbol";
import Options from "./pages/Options";
import Futures from "./pages/Futures";
import Predictions from "./pages/Predictions";
import { TelemetryBar } from "./components/DeskTelemetry";
import { LiveStrip } from "./components/LiveStrip";
import { startUpdater } from "./lib/updater";
import { startChatLink } from "./lib/chat/link";
import { adoptCryptoFocus, adoptParking } from "./lib/agent/golive";
import Crypto from "./pages/Crypto";
import Transfers from "./pages/Transfers";
import Analyst from "./pages/Analyst";
import NoshX from "./pages/NoshX";
import Ledger from "./pages/Ledger";
import Settings from "./pages/Settings";

export type Route =
  | { page: "lab" }
  | { page: "predictions" }
  | { page: "home" }
  | { page: "market" }
  | { page: "symbol"; symbol: string }
  | { page: "options"; symbol?: string }
  | { page: "futures" }
  | { page: "crypto" }
  | { page: "transfers" }
  | { page: "noshx" }
  | { page: "analyst" }
  | { page: "ledger" }
  | { page: "settings" };

export type Nav = (r: Route) => void;

const NAV: { page: Route["page"]; label: string }[] = [
  { page: "home", label: "Investing" },
  { page: "noshx", label: "Nosh X" },
  { page: "market", label: "Markets" },
  { page: "options", label: "Options" },
  { page: "futures", label: "Futures" },
  { page: "crypto", label: "Crypto" },
  { page: "analyst", label: "Autopilot" },
  { page: "lab", label: "Lab" },
  { page: "predictions", label: "Predictions" },
  { page: "ledger", label: "Ledger" },
];

const TAPE = ["SPY", "QQQ", "DIA", "IWM", "^VIX", "ES=F", "NQ=F", "CL=F", "GC=F", "^TNX", "DX-Y.NYB", "BTC-USD", "XRP-USD", "ETH-USD", "SOL-USD", "NVDA", "AAPL", "MSFT", "TSLA"];
const TAPE_NAME: Record<string, string> = { "^VIX": "VIX", "ES=F": "S&P fut", "NQ=F": "NDX fut", "CL=F": "Crude", "GC=F": "Gold", "^TNX": "10Y", "DX-Y.NYB": "Dollar", "BTC-USD": "BTC", "ETH-USD": "ETH", "SOL-USD": "SOL" };

/** A live quote tape that scrolls under the nav. Every number is a real quote, or "—". */
function Tape({ go }: { go: Nav }) {
  const q = useAsync(() => getQuotes(TAPE), [], 15_000);
  const items = (k: number) => (
    <span key={k} aria-hidden={k === 1}>
      {TAPE.map((s) => {
        const v = q.data?.[s];
        const ok = v && !(v instanceof Error);
        return (
          <button key={s} className="tape-item" tabIndex={k ? -1 : 0} onClick={() => go({ page: "symbol", symbol: s })}>
            <b>{TAPE_NAME[s] ?? s}</b> <span className="num">{ok ? fmt.num(v.price) : "—"}</span>{" "}
            <span className={`num ${ok ? tone(v.changePct) : "faint"}`}>{ok ? `${v.changePct >= 0 ? "▲" : "▼"} ${fmt.pct(Math.abs(v.changePct), 2, false)}` : q.loading ? "…" : "unfilled"}</span>
          </button>
        );
      })}
    </span>
  );
  return (
    <div className="marquee tape" aria-label="Live market tape">
      <div className="marquee-track">{[0, 1].map(items)}</div>
    </div>
  );
}

function AccountMenu({ go, onLogout }: { go: Nav; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [open]);
  const pick = (r: Route) => {
    setOpen(false);
    go(r);
  };
  return (
    <div className="acct" onClick={(e) => e.stopPropagation()}>
      <button className="navlink" aria-expanded={open} onClick={() => setOpen(!open)}>Account ▾</button>
      {open && (
        <div className="acct-menu">
          <button onClick={() => pick({ page: "home" })}>Portfolio</button>
          <button onClick={() => pick({ page: "transfers" })}>Transfers · Robinhood</button>
          <button onClick={() => pick({ page: "settings" })}>Settings</button>
          <hr />
          <div className="acct-status">
            <span>Robinhood</span>
            <span className={robinhood.state === "connected" ? "v-GO" : "faint"}>{robinhood.state === "connected" ? "● connected" : `○ ${robinhood.state}`}</span>
            <span>Autopilot</span>
            <span className={autopilot.running() ? "v-GO" : "faint"}>{autopilot.busy() ? "◐ researching" : autopilot.running() ? "● scheduled" : "○ off"}</span>
          </div>
          <hr />
          <button onClick={onLogout}>Log out</button>
        </div>
      )}
    </div>
  );
}

function SearchBox({ go }: { go: Nav }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<{ symbol: string; name: string; type: string; exchange: string }[]>([]);
  const [active, setActive] = useState(0);
  const [err, setErr] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!q.trim()) {
      setHits([]);
      return;
    }
    const id = setTimeout(() => {
      search(q).then(
        (h) => {
          setHits(h);
          setErr("");
          setActive(0);
        },
        (e) => setErr((e as Error).message),
      );
    }, 180);
    return () => clearTimeout(id);
  }, [q]);

  const pick = (sym: string) => {
    setQ("");
    setHits([]);
    go({ page: "symbol", symbol: sym });
  };

  return (
    <div className="search">
      <input
        ref={input}
        className="input"
        placeholder="Search any stock, ETF, index, future  (Ctrl K)"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, hits.length - 1));
          if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          if (e.key === "Enter") {
            if (hits[active]) pick(hits[active].symbol);
            else if (q.trim()) pick(q.trim().toUpperCase());
          }
          if (e.key === "Escape") setQ("");
        }}
        aria-label="Search symbols"
      />
      {(hits.length > 0 || err) && q && (
        <div className="results">
          {err && <div className="faint" style={{ padding: 10 }}>{err}</div>}
          {hits.map((h, i) => (
            <button key={h.symbol} className={i === active ? "active" : ""} onClick={() => pick(h.symbol)}>
              <span className="num" style={{ width: 80 }}>{h.symbol}</span>
              <span style={{ flex: 1 }}>{h.name}</span>
              <span className="faint">{h.type} · {h.exchange}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

async function windowAction(a: "min" | "max" | "close") {
  if (!isDesktop()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  if (a === "min") await w.minimize();
  if (a === "max") await w.toggleMaximize();
  if (a === "close") await w.close();
}

// Keep navigation and the kill switch available if a route chunk fails.
class WorkspaceBoundary extends Component<{ children: ReactNode; screen: string }, { failed: boolean; reason: string }> {
  state = { failed: false, reason: "" };
  static getDerivedStateFromError(error: unknown) {
    const reason = error instanceof Error ? error.message : "Unexpected rendering error";
    return { failed: true, reason: reason.replace(/https?:\/\/\S+/g, "[URL]").slice(0, 180) };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="note" role="alert">
        <p>Couldn’t open {this.props.screen}. {this.state.reason}</p>
        <button className="btn sm" onClick={() => this.setState({ failed: false, reason: "" })}>Retry screen</button>
        <button className="btn sm" onClick={() => window.location.reload()}>Reload desk</button>
      </section>
    );
  }
}

export default function App() {
  const [route, setRoute] = useState<Route>({ page: store.session()?.via === "robinhood" && store.settings().venue==="paper" ? "analyst" : "home" });
  const [settings, setSettings] = useState(store.settings());
  const [kill, setKill] = useState(store.killSwitch());
  const [session, setSession] = useState(store.session());
  useEffect(() => { if (session && isDesktop()) return startRadar(); }, [session, settings.venue, settings.rhAccount]);
  useEffect(() => {
    const f = () => {
      const next = store.session();
      setSession(next);
      setRoute({ page: next?.via === "robinhood" ? "analyst" : "home" });
    };
    window.addEventListener("noshtock:session", f);
    return () => window.removeEventListener("noshtock:session", f);
  }, []);
  const subRh = useCallback((f: () => void) => robinhood.onChange(f) as () => void, []);
  const subAp = useCallback((f: () => void) => autopilot.onChange(f) as () => void, []);
  useTick(subRh);
  useTick(subAp);

  useEffect(() => {
    const s = () => setSettings(store.settings());
    const k = () => setKill(store.killSwitch());
    window.addEventListener("noshtock:settings", s);
    window.addEventListener("noshtock:kill", k);
    return () => {
      window.removeEventListener("noshtock:settings", s);
      window.removeEventListener("noshtock:kill", k);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  // Reconnect to Robinhood silently when a login is already saved.
  useEffect(() => {
    if (!isDesktop() || !session || (session.via !== "robinhood" && settings.venue !== "robinhood")) return;
    let active = true;
    robinhood.hasSavedLogin().then((has) => {
      if (active && has && robinhood.state === "disconnected") robinhood.connect().catch(() => undefined);
    });
    return () => { active = false; };
  }, [session, settings.venue]);

  useEffect(() => { if (isDesktop()) return startUpdater(); }, []);
  useEffect(() => { if (isDesktop()) return startChatLink(); }, []);

  // The crypto plan applies to setups made by older versions. Paper stays paper.
  useEffect(() => { if (isDesktop()) { adoptCryptoFocus(); adoptParking(); } }, []);

  // Real trading was left on: keep trying to reconnect, quietly, until a person is needed.
  useEffect(() => {
    if (!isDesktop() || !session || settings.venue !== "robinhood") return;
    const id = setInterval(() => {
      if (!store.autopilotOn() || robinhood.needsPerson || !["error", "disconnected"].includes(robinhood.state)) return;
      robinhood.connect({ silent: true }).catch(() => {
        if (robinhood.needsPerson) notify("NOSHTOCK stopped trading", robinhood.error).catch(() => undefined);
      });
    }, 60_000);
    return () => clearInterval(id);
  }, [session, settings.venue]);

  // Autopilot carries on after a restart, but only if the person left it running.
  useEffect(() => {
    if (!isDesktop() || !session || autopilot.running() || !store.autopilotOn()) return;
    if (settings.autonomy === "autopilot" && (settings.venue === "paper" || (robinhood.state === "connected" && settings.rhAccount))) autopilot.start();
  }, [session, settings.venue, settings.autonomy, settings.rhAccount, robinhood.state]);

  const pending = autopilot.queue().filter((q) => q.status === "pending").length;
  const page = useMemo(() => {
    switch (route.page) {
      case "home":
        return <Home key={JSON.stringify([settings.venue, settings.rhAccount, settings.rhRhsAccount, robinhood.state])} go={setRoute} />;
      case "market":
        return <Market go={setRoute} />;
      case "symbol":
        return <SymbolPage key={route.symbol} symbol={route.symbol} go={setRoute} />;
      case "options":
        return <Options initial={route.symbol} go={setRoute} />;
      case "futures":
        return <Futures go={setRoute} />;
      case "crypto":
        return <Crypto go={setRoute} />;
      case "transfers":
        return <Transfers key={JSON.stringify([settings.rhAccount,robinhood.state])} />;
      case "noshx":
        return <NoshX go={setRoute} />;
      case "analyst":
        return <Analyst go={setRoute} />;
      case "predictions": return <Predictions />;
      case "lab": return <Lab key={settings.rhAccount} />;
      case "ledger":
        return <Ledger />;
      case "settings":
        return <Settings />;
    }
  }, [route, settings.venue, settings.rhAccount, settings.rhRhsAccount, robinhood.state]);

  const winbtns = isDesktop() && (
    <div className="winbtns">
      <button onClick={() => windowAction("min")} aria-label="Minimise">–</button>
      <button onClick={() => windowAction("max")} aria-label="Maximise">□</button>
      <button onClick={() => windowAction("close")} aria-label="Close">×</button>
    </div>
  );

  if (!session) {
    return (
      <div className="app-login">
        {isDesktop() && <div className="login-winbar" data-tauri-drag-region>{winbtns}</div>}
        <Login />
      </div>
    );
  }

  const live = settings.venue === "robinhood";
  return (
    <div className="app">
      <header className="topnav" data-tauri-drag-region>
        <button className="brand" onClick={() => setRoute({ page: "home" })} aria-label="NOSHTOCK home">
          <span className="brand-mark" aria-hidden />
          <span>NOSH<em>tock</em></span>
        </button>
        <SearchBox go={setRoute} />
        <div className="drag" data-tauri-drag-region />
        <nav className="navlinks" aria-label="Desk">
          {NAV.map((r) => (
            <button key={r.page} className="navlink" aria-current={route.page === r.page ? "page" : undefined} onClick={() => setRoute({ page: r.page } as Route)}>
              {r.label}
              {r.page === "analyst" && pending > 0 && <span className="badge">{pending}</span>}
            </button>
          ))}
          <AccountMenu go={setRoute} onLogout={() => store.setSession(null)} />
        </nav>
        <button onClick={() => setRoute({page:"settings"})} className={`venue ${live ? "live" : ""}`} title={live ? "Robinhood · manage live account" : "Paper is active · click to set up Live"}>
          <span className="pulse" />
          <Scramble text={live ? (robinhood.state==="connected" ? "LIVE" : "OFFLINE") : "PAPER / LIVE"} />
        </button>
        <label className="switch kill" title="Kill switch: halts every order from the desk">
          <input type="checkbox" checked={kill} onChange={(e) => store.setKillSwitch(e.target.checked)} aria-label="Kill switch" />
          <span className={kill ? "v-NO-GO" : "faint"}>{kill ? "HALTED" : "Kill"}</span>
        </label>
        {winbtns}
      </header>
      <Tape go={setRoute} />
      <TelemetryBar open={() => setRoute({ page: "predictions" })} />
      {isDesktop() && route.page !== "analyst" && <LiveStrip />}
      <main className="main">
        <div className="page-in" key={route.page + ("symbol" in route ? route.symbol ?? "" : "")}>
          {!isDesktop() && (
            <div className="note" style={{ marginBottom: 20, fontSize: 13 }}>
              Web preview. Market data the browser isn't allowed to reach, the ledger, Robinhood and auto-trading run in the NOSHTOCK desktop app; here, what can't be read shows as unfilled, never as made-up numbers.{" "}
              {isHostedPreview() ? "Nosh X chat works here on your Claude account with live web search." : "Nosh X chat needs the desktop app or the claude.ai preview."}{" "}
              <a href="https://github.com/Ignosha/NOSHTOCK/actions/workflows/build.yml" target="_blank" rel="noreferrer">Download the desktop app</a>
            </div>
          )}
          <WorkspaceBoundary screen={route.page}>
            {page}
          </WorkspaceBoundary>
        </div>
      </main>
    </div>
  );
}
