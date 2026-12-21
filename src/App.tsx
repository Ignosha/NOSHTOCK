import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDesktop } from "./lib/native";
import { isHostedPreview } from "./lib/noshx/agent";
import { search } from "./lib/market/yahoo";
import { store } from "./lib/settings";
import { robinhood } from "./lib/broker/robinhood";
import { autopilot } from "./lib/agent/autopilot";
import { useTick } from "./components/ui";
import Home from "./pages/Home";
import Market from "./pages/Market";
import SymbolPage from "./pages/Symbol";
import Options from "./pages/Options";
import Futures from "./pages/Futures";
import Crypto from "./pages/Crypto";
import Transfers from "./pages/Transfers";
import Analyst from "./pages/Analyst";
import NoshX from "./pages/NoshX";
import Ledger from "./pages/Ledger";
import Settings from "./pages/Settings";

export type Route =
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

const RAIL: { page: Route["page"]; label: string }[] = [
  { page: "home", label: "Portfolio" },
  { page: "noshx", label: "Nosh X" },
  { page: "market", label: "All stocks" },
  { page: "options", label: "Options" },
  { page: "futures", label: "Futures" },
  { page: "crypto", label: "Crypto" },
  { page: "transfers", label: "Transfers" },
  { page: "analyst", label: "Autopilot" },
  { page: "ledger", label: "Ledger" },
  { page: "settings", label: "Settings" },
];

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

export default function App() {
  const [route, setRoute] = useState<Route>(isDesktop() ? { page: "home" } : { page: "noshx" });
  const [settings, setSettings] = useState(store.settings());
  const [kill, setKill] = useState(store.killSwitch());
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
    if (!isDesktop()) return;
    robinhood.hasSavedLogin().then((has) => {
      if (has && robinhood.state === "disconnected") robinhood.connect().catch(() => undefined);
    });
  }, []);

  const pending = autopilot.queue().filter((q) => q.status === "pending").length;
  const page = useMemo(() => {
    switch (route.page) {
      case "home":
        return <Home go={setRoute} />;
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
        return <Transfers />;
      case "noshx":
        return <NoshX go={setRoute} />;
      case "analyst":
        return <Analyst go={setRoute} />;
      case "ledger":
        return <Ledger />;
      case "settings":
        return <Settings />;
    }
  }, [route]);

  return (
    <div className="app">
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          NOSH<em>tock</em>
        </div>
        <SearchBox go={setRoute} />
        <div className="drag" data-tauri-drag-region />
        <span className="label">{settings.venue === "paper" ? "Paper venue" : "Robinhood"} · {settings.autonomy}</span>
        <label className="switch kill" title="Kill switch: halts every order from the desk">
          <input type="checkbox" checked={kill} onChange={(e) => store.setKillSwitch(e.target.checked)} aria-label="Kill switch" />
          <span className={kill ? "v-NO-GO" : "faint"}>{kill ? "HALTED" : "Kill switch"}</span>
        </label>
        {isDesktop() && (
          <div className="winbtns">
            <button onClick={() => windowAction("min")} aria-label="Minimise">–</button>
            <button onClick={() => windowAction("max")} aria-label="Maximise">□</button>
            <button onClick={() => windowAction("close")} aria-label="Close">×</button>
          </div>
        )}
      </header>
      <nav className="rail" aria-label="Desk">
        {RAIL.map((r) => (
          <button key={r.page} aria-current={route.page === r.page ? "page" : undefined} onClick={() => setRoute({ page: r.page } as Route)}>
            {r.label}
            {r.page === "analyst" && pending > 0 && <span className="num v-HOLD">{pending}</span>}
          </button>
        ))}
        <div className="foot">
          <div className="label">Robinhood</div>
          <div className={robinhood.state === "connected" ? "v-GO" : "faint"} style={{ fontSize: 12 }}>
            {robinhood.state === "connected" ? "● connected" : robinhood.state === "error" ? "● error" : `○ ${robinhood.state}`}
          </div>
          <div className="label" style={{ marginTop: 6 }}>Autopilot</div>
          <div className={autopilot.running() ? "v-GO" : "faint"} style={{ fontSize: 12 }}>
            {autopilot.busy() ? "◐ researching" : autopilot.running() ? "● scheduled" : "○ off"}
          </div>
        </div>
      </nav>
      <main className="main">
        {!isDesktop() && (
          <div className="card faint" style={{ marginBottom: 20, fontSize: 13 }}>
            Web preview. Market data, the ledger, Robinhood and auto-trading run in the NOSHTOCK desktop app; here, sources the browser can't reach show as unfilled, never as made-up numbers.{" "}
            {isHostedPreview() ? "Nosh X chat works here on your Claude account with live web search." : "Nosh X chat needs the desktop app or the claude.ai preview, which run it on your Claude account."}{" "}
            <a href="https://github.com/Ignosha/NOSHTOCK/actions/workflows/build.yml" target="_blank" rel="noreferrer">Download the desktop app</a>
          </div>
        )}
        {page}
      </main>
    </div>
  );
}

