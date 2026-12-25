/**
 * Bridge to the native layer (src-tauri/src/lib.rs). Every call here fails
 * loudly outside the desktop app: the desk never pretends to have a
 * keychain, a ledger or a broker it cannot reach.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const isDesktop = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function requireDesktop(what: string) {
  if (!isDesktop()) throw new Error(`${what} needs the NOSHTOCK desktop app (run \`npm run tauri:dev\`).`);
}

export const secrets = {
  async get(name: string): Promise<string | null> {
    requireDesktop("The OS keychain");
    return (await invoke<string | null>("secret_get", { name })) ?? null;
  },
  async set(name: string, value: string): Promise<void> {
    requireDesktop("The OS keychain");
    await invoke("secret_set", { name, value });
  },
  async remove(name: string): Promise<void> {
    requireDesktop("The OS keychain");
    await invoke("secret_delete", { name });
  },
};

export interface LedgerRecord {
  seq: number;
  ts: number;
  prev: string;
  hash: string;
  payload: string;
}

export interface VerifyReport {
  ok: boolean;
  records: number;
  head: string;
  broken_at: number | null;
  reason: string | null;
}

export const nativeLedger = {
  append(payload: unknown): Promise<LedgerRecord> {
    requireDesktop("The decision ledger");
    return invoke<LedgerRecord>("ledger_append", { payload: JSON.stringify(payload) });
  },
  read(limit?: number): Promise<LedgerRecord[]> {
    requireDesktop("The decision ledger");
    return invoke<LedgerRecord[]>("ledger_read", { limit: limit ?? null });
  },
  verify(): Promise<VerifyReport> {
    requireDesktop("The decision ledger");
    return invoke<VerifyReport>("ledger_verify");
  },
  exportRaw(): Promise<string> {
    requireDesktop("The decision ledger");
    return invoke<string>("ledger_export");
  },
};

export interface OAuthCallback {
  code: string | null;
  state: string | null;
  error: string | null;
}

export const OAUTH_REDIRECT = "http://127.0.0.1:47913/callback";

/** Start the loopback listener; resolves once listening, with the pending callback inside. */
export async function oauthListen(): Promise<{ callback: Promise<OAuthCallback> }> {
  requireDesktop("Robinhood sign-in");
  let resolve!: (cb: OAuthCallback) => void;
  const result = new Promise<OAuthCallback>((r) => (resolve = r));
  const unlisten = await listen<OAuthCallback>("oauth-callback", (e) => {
    unlisten();
    resolve(e.payload);
  });
  try {
    await invoke<string>("oauth_listen");
  } catch (error) {
    unlisten();
    throw error;
  }
  return { callback: result };
}

export function claudeCli(prompt: string, binary?: string): Promise<string> {
  requireDesktop("The Claude Code engine");
  return invoke<string>("claude_cli", { prompt, binary: binary ?? null });
}

export async function openExternal(url: string): Promise<void> {
  if (isDesktop()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener");
  }
}

export async function notify(title: string, body: string): Promise<void> {
  if (!isDesktop()) return;
  const n = await import("@tauri-apps/plugin-notification");
  let granted = await n.isPermissionGranted();
  if (!granted) granted = (await n.requestPermission()) === "granted";
  if (granted) n.sendNotification({ title, body });
}

export interface UpdateFound {
  current: string | null;
  latest: string | null;
  newer: boolean;
  failed_before: boolean;
  blocked: string | null;
}
export interface UpdateOutcome {
  from: string;
  to: string;
  ok: boolean;
  why: string;
}
export const nativeUpdate = {
  check: () => invoke<UpdateFound>("update_check"),
  download: () => invoke<string>("update_download"),
  /** Quits the app. The new version opens by itself. */
  install: () => invoke<void>("update_install"),
  loaded: () => invoke<UpdateOutcome | null>("update_loaded"),
  /** Tells the program that this page still works. Silence makes it load the page again. */
  alive: () => invoke<void>("page_alive"),
};

/** Nosh X desk bridge (local MCP server that relays tool calls to this page). */
export interface BridgeInfo {
  url: string;
  token: string;
}
export interface BridgeCall {
  id: number;
  name: string;
  arguments: Record<string, unknown>;
}
export const bridge = {
  start(tools: unknown[]): Promise<BridgeInfo> {
    requireDesktop("Nosh X on your Claude account");
    return invoke<BridgeInfo>("bridge_start", { tools });
  },
  reply(id: number, result: unknown): Promise<void> {
    return invoke("bridge_reply", { id, result });
  },
  onCall(fn: (c: BridgeCall) => void): Promise<() => void> {
    return listen<BridgeCall>("bridge-call", (e) => fn(e.payload));
  },
};

/** Claude chats, through the NOSHTOCK Connect extension on this computer. */
export const chatNative = {
  start: (tools: unknown[]) => invoke<void>("chat_start", { tools }),
  stop: () => invoke<void>("chat_stop"),
  reply: (id: number, result: unknown) => invoke<void>("chat_reply", { id, result }),
  onCall: (fn: (c: BridgeCall) => void): Promise<() => void> => listen<BridgeCall>("chat-call", (e) => fn(e.payload)),
};

export function claudeAgent(run: { prompt: string; binary?: string; system: string; mcpConfig: string; resume?: string; model?: string }): Promise<string> {
  requireDesktop("Nosh X on your Claude account");
  return invoke<string>("claude_agent", {
    run: { prompt: run.prompt, binary: run.binary ?? null, system: run.system, mcp_config: run.mcpConfig, resume: run.resume ?? null, model: run.model ?? null },
  });
}

/** OpenCode's free hosted models: no key, no account, every tool denied. */
export function opencodeModels(): Promise<string[]> {
  requireDesktop("OpenCode");
  return invoke<string[]>("opencode_models");
}
export function opencodeRun(model: string, prompt: string): Promise<string> {
  requireDesktop("OpenCode");
  return invoke<string>("opencode_run", { model, prompt });
}
