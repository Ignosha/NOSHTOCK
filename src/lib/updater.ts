/** Keeps the app on the newest published version. The replacing itself is in src-tauri/src/update.rs. */
import { autopilot } from "./agent/autopilot";
import { nativeLedger, nativeUpdate, notify } from "./native";
import { store } from "./settings";

export type Phase = "idle" | "checking" | "current" | "downloading" | "ready" | "installing" | "blocked" | "error";
export interface UpdateView {
  phase: Phase;
  say: string;
  current: string | null;
}

const CHECK_EVERY = 30 * 60_000;
/** Never restart the app under someone's hands. */
export const QUIET_MS = 3 * 60_000;

let view: UpdateView = { phase: "idle", say: "Not checked yet.", current: null };
let touched = Date.now();
let ready = "";
const listeners = new Set<() => void>();

function show(phase: Phase, say: string, current = view.current) {
  view = { phase, say, current };
  listeners.forEach((f) => f());
}

/** A restart is safe: nothing is trading and nobody is using the app. */
export function mayRestart(now: number, lastTouch: number, idle: boolean): boolean {
  return idle && now - lastTouch >= QUIET_MS;
}

const working = () => ["checking", "downloading", "installing"].includes(view.phase);

export const updater = {
  view: () => view,
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  /** `asked` is a person pressing the button, who may retry a version that failed before. */
  async check(asked = false): Promise<void> {
    if (working() || (ready && !asked)) return;
    show("checking", "Checking for a new version…");
    try {
      const f = await nativeUpdate.check();
      if (f.blocked) return show("blocked", f.blocked, f.current);
      if (!f.latest) return show("current", "No version is published yet.", f.current);
      if (!f.newer) return show("current", "You have the newest version.", f.current);
      if (f.failed_before && !asked) return show("current", `Version ${f.latest} would not open here, so this one stays until the next version.`, f.current);
      if (!store.settings().autoUpdate && !asked) return show("current", `Version ${f.latest} is out. Press Check now to download it.`, f.current);
      show("downloading", `Downloading version ${f.latest}…`, f.current);
      ready = await nativeUpdate.download();
      show("ready", `Version ${ready} is ready. It installs as soon as nothing is trading.`);
    } catch (e) {
      ready = "";
      show("error", `Could not update: ${e instanceof Error ? e.message : String(e)} It tries again in 30 minutes.`);
    }
  },
  async install(): Promise<void> {
    if (!ready || working()) return;
    if (!autopilot.idle()) return show("ready", `Version ${ready} is ready. It is waiting for a check or an order to finish.`);
    const carryOn = autopilot.hold();
    show("installing", `Restarting into version ${ready}…`);
    try {
      await nativeUpdate.install(); // the app quits here
    } catch (e) {
      ready = "";
      carryOn();
      show("error", `Could not update: ${e instanceof Error ? e.message : String(e)} It tries again in 30 minutes.`);
    }
  },
};

async function report() {
  const o = await nativeUpdate.loaded();
  if (!o) return;
  await nativeLedger.append({ kind: "update", ...o }).catch(() => undefined);
  await notify("NOSHTOCK", o.ok ? `Updated to version ${o.to}.` : `Version ${o.to} did not work here, so version ${o.from} is back. ${o.why}`).catch(() => undefined);
}

export function startUpdater(): () => void {
  void report().catch(() => undefined);
  const pulse = setInterval(() => void nativeUpdate.alive().catch(() => undefined), 20_000);
  void nativeUpdate.alive().catch(() => undefined);
  const touch = () => { touched = Date.now(); };
  window.addEventListener("pointerdown", touch);
  window.addEventListener("keydown", touch);
  const first = setTimeout(() => void updater.check(), 20_000);
  const every = setInterval(() => void updater.check(), CHECK_EVERY);
  const wait = setInterval(() => {
    if (view.phase === "ready" && store.settings().autoUpdate && mayRestart(Date.now(), touched, autopilot.idle())) void updater.install();
  }, 15_000);
  return () => {
    window.removeEventListener("pointerdown", touch);
    window.removeEventListener("keydown", touch);
    clearInterval(pulse);
    clearTimeout(first);
    clearInterval(every);
    clearInterval(wait);
  };
}
