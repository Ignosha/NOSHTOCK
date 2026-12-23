/**
 * Robinhood's agentic Trading MCP (https://agent.robinhood.com/mcp/trading),
 * reached directly by the desk — not by the analyst. Claude never holds the
 * order tools: it proposes, the gate decides, and this client executes only
 * a GO (or a HOLD a person explicitly overrides in Propose mode).
 *
 * Sign-in is standard MCP OAuth (discovery, dynamic client registration,
 * PKCE) with a loopback redirect. Tokens live in the OS keychain.
 * Orders reach only the account Robinhood marks agentic_allowed.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { netFetch } from "../http";
import { OAUTH_REDIRECT, oauthListen, openExternal, secrets, type OAuthCallback } from "../native";

export const ROBINHOOD_MCP_URL = "https://agent.robinhood.com/mcp/trading";
export const KEYCHAIN_LOCKED = "Your saved Robinhood sign-in could not be read from the macOS keychain. Reopen NOSHTOCK and choose Always Allow when macOS asks.";
export const SIGN_IN_AGAIN = "Your Robinhood sign-in has expired. Press Connect Robinhood.";
const S_CLIENT = "robinhood.mcp.client";
const S_TOKENS = "robinhood.mcp.tokens";

class DeskOAuthProvider implements OAuthClientProvider {
  private nonce = "";
  state() {
    this.nonce = crypto.randomUUID();
    return this.nonce;
  }
  verifyCallback(cb: OAuthCallback) {
    const expected = this.nonce;
    this.nonce = "";
    if (cb.error || !cb.code) throw new Error(cb.error === "timed out" ? "Sign-in timed out. Try again." : "Robinhood sign-in was not completed. Try again.");
    if (!expected || cb.state !== expected) throw new Error("Sign-in response did not match this session. Try again.");
    return cb.code;
  }
  private verifier = "";
  pendingCallback: Promise<OAuthCallback> | null = null;

  get redirectUrl() {
    return OAUTH_REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "NOSHTOCK Desk",
      redirect_uris: [OAUTH_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const raw = await secrets.get(S_CLIENT);
    return raw ? JSON.parse(raw) : undefined;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) {
    await secrets.set(S_CLIENT, JSON.stringify(info));
  }
  async tokens(): Promise<OAuthTokens | undefined> {
    const raw = await secrets.get(S_TOKENS);
    return raw ? JSON.parse(raw) : undefined;
  }
  async saveTokens(tokens: OAuthTokens) {
    await secrets.set(S_TOKENS, JSON.stringify(tokens));
  }
  /** Only a person's press may open the browser. Reconnecting in the background never does. */
  interactive = false;
  async redirectToAuthorization(url: URL) {
    if (!this.interactive) throw new Error(SIGN_IN_AGAIN);
    // Listen first, then open the browser, so the redirect cannot arrive early.
    this.pendingCallback = (await oauthListen()).callback;
    await openExternal(url.toString());
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier") {
    if (scope === "all" || scope === "tokens") await secrets.remove(S_TOKENS);
    if (scope === "all" || scope === "client") await secrets.remove(S_CLIENT);
  }
}

export interface ToolInfo {
  name: string;
  description: string;
}

export type ConnState = "disconnected" | "connecting" | "awaiting-browser" | "connected" | "error";

/** Pull the JSON payload out of an MCP tool result. */
function payload(result: any): any {
  if (result?.isError) {
    const msg = (result.content ?? []).map((c: any) => c.text ?? "").join(" ").trim();
    throw new Error(msg || "Robinhood tool returned an error");
  }
  if (result?.structuredContent) return result.structuredContent;
  const text = (result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The server no longer knows this session, or the connection was already closed: nothing was processed. */
export function sessionEnded(e: unknown): boolean {
  const { code, message = "" } = (e ?? {}) as { code?: number; message?: string };
  return code === 404 || (code === 400 && /session/i.test(message)) || message === "Not connected";
}

export class RobinhoodMcp {
  private client: Client | null = null;
  private provider = new DeskOAuthProvider();
  state: ConnState = "disconnected";
  error = "";
  tools: ToolInfo[] = [];
  private listeners = new Set<() => void>();

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private set(state: ConnState, error = "") {
    this.state = state;
    this.error = error;
    this.listeners.forEach((f) => f());
  }


  async hasSavedLogin(): Promise<boolean> {
    try {
      return !!(await this.provider.tokens());
    } catch {
      // The sign-in may still be there: after an update macOS asks before a new build may read it.
      this.set("error", KEYCHAIN_LOCKED);
      return false;
    }
  }

  /** Trying again by itself cannot help: a person has to sign in or unlock the keychain. */
  get needsPerson() {
    return this.error === SIGN_IN_AGAIN || this.error === KEYCHAIN_LOCKED;
  }

  async connect(opts: { silent?: boolean } = {}): Promise<void> {
    if (this.state === "connecting" || this.state === "awaiting-browser") throw new Error("Sign-in already in progress.");
    if (this.state === "connected") return;
    this.set("connecting");
    this.tools = [];
    this.provider.interactive = !opts.silent;
    try {
      await this.startSession();
    } catch (err) {
      this.provider.pendingCallback = null;
      this.set("error", err instanceof Error ? err.message : "Robinhood sign-in failed. Try again.");
      throw err;
    } finally {
      this.provider.interactive = false;
    }
  }

  private async startSession() {
    const [{ Client }, { StreamableHTTPClientTransport }, { UnauthorizedError }, { CfWorkerJsonSchemaValidator }] = await Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
      import("@modelcontextprotocol/sdk/client/auth.js"),
      import("@modelcontextprotocol/sdk/validation/cfworker"),
    ]).catch((error) => {
      this.set("error", "Unable to load Robinhood connection tools.");
      throw error;
    });
    const transport = () => new StreamableHTTPClientTransport(new URL(ROBINHOOD_MCP_URL), {
      authProvider: this.provider,
      fetch: netFetch as any,
    });
    const client = new Client({ name: "noshtock-desk", version: "0.1.0" }, {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    });
    const initial = transport();
    try {
      try {
        await client.connect(initial);
      } catch (e) {
        if (!(e instanceof UnauthorizedError)) {
          this.set("error", (e as Error).message);
          throw e;
        }
        // First sign-in (or expired refresh): finish the browser flow.
        this.set("awaiting-browser");
        const pending = this.provider.pendingCallback;
        if (!pending) {
          this.set("error", "Sign-in did not start");
          throw e;
        }
        const cb = await pending;
        this.provider.pendingCallback = null;
        await initial.finishAuth(this.provider.verifyCallback(cb));
        this.set("connecting");
        await client.connect(transport());
      }
      const list = await client.listTools();
      this.tools = list.tools.map((t) => ({ name: t.name, description: t.description ?? "" }));
      this.client = client;
      this.set("connected");
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  async disconnect(forget = false) {
    await this.client?.close().catch(() => undefined);
    this.client = null;
    if (forget) await this.provider.invalidateCredentials("all");
    this.set("disconnected");
  }

  private resolveTool(base: string): string {
    // Official names are unprefixed; tolerate a robinhood_ prefix from proxies.
    const hit = this.tools.find((t) => t.name === base) ?? this.tools.find((t) => t.name === `robinhood_${base}`);
    if (!hit) throw new Error(`Robinhood MCP does not expose ${base}`);
    return hit.name;
  }

  async call<T = any>(base: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.client) throw new Error("Robinhood is not connected");
    const send = () => this.client!.callTool({ name: this.resolveTool(base), arguments: args });
    try {
      return payload(await send()) as T;
    } catch (e) {
      if ((e as Error)?.message === SIGN_IN_AGAIN) this.set("error", SIGN_IN_AGAIN);
      if (!sessionEnded(e)) throw e;
      // Robinhood ended the session, so it never saw this request. Open a new one and send it once more.
      await this.reopen();
      return payload(await send()) as T;
    }
  }

  private reopening: Promise<void> | null = null;
  private reopen(): Promise<void> {
    this.reopening ??= (async () => {
      const old = this.client;
      try {
        await this.startSession();
        await old?.close().catch(() => undefined);
      } catch (e) {
        this.set("error", (e as Error).message);
        throw e;
      }
    })().finally(() => { this.reopening = null; });
    return this.reopening;
  }

  has(base: string) {
    return this.tools.some((t) => t.name === base || t.name === `robinhood_${base}`);
  }

  // ── typed reads ──
  accounts() {
    return this.call<any>("get_accounts");
  }
  portfolio(account: string) {
    return this.call<any>("get_portfolio", { account_number: account });
  }
  positions(account: string) {
    return this.call<any>("get_equity_positions", { account_number: account });
  }
  optionPositions(account: string) {
    return this.call<any>("get_option_positions", { account_number: account, nonzero: true });
  }
  quotes(symbols: string[]) {
    return this.call<any>("get_equity_quotes", { symbols });
  }
  priceBook(symbols: string[]) {
    return this.call<any>("get_equity_price_book", { symbols: symbols.slice(0, 4) });
  }
  orders(account: string) {
    return this.call<any>("get_equity_orders", { account_number: account });
  }
  /** Finished daily bars for up to 75 symbols at once. */
  dailyBars(symbols: string[], start: string) {
    return this.call<any>("get_equity_historicals", { symbols, start_time: start, interval: "day" });
  }
  earnings(symbol: string) {
    return this.call<any>("get_earnings_results", { symbol });
  }
  /** One order by id, in any state. */
  equityOrder(account: string, orderId: string) {
    return this.call<any>("get_equity_orders", { account_number: account, order_id: orderId });
  }
  cryptoOrder(rhs: string, orderId: string) {
    return this.call<any>("get_crypto_orders", { rhs_account_number: rhs, order_id: orderId });
  }
  optionInstruments(args: { chain_symbol: string; expiration_dates: string; strike_price: string; type: "call" | "put" }) {
    return this.call<any>("get_option_instruments", { ...args, state: "active" });
  }

  // ── orders: review first, then place with an idempotency key ──
  reviewEquity(args: EquityOrderArgs) {
    return this.call<any>("review_equity_order", { ...args });
  }
  placeEquity(args: EquityOrderArgs & { ref_id: string }) {
    return this.call<any>("place_equity_order", { ...args });
  }
  reviewOption(args: OptionOrderArgs) {
    return this.call<any>("review_option_order", { ...args });
  }
  placeOption(args: OptionOrderArgs & { ref_id: string }) {
    return this.call<any>("place_option_order", { ...args });
  }
  // ── crypto (keyed by the numeric rhs_account_number) ──
  cryptoQuotes(symbols: string[], rhs?: string) {
    return this.call<any>("get_crypto_quotes", { symbols, ...(rhs ? { rhs_account_number: rhs } : {}) });
  }
  cryptoPositions(rhs: string) {
    return this.call<any>("get_crypto_positions", { rhs_account_number: rhs });
  }
  currencyPairs() {
    return this.call<any>("get_currency_pairs", { limit: 700 });
  }
  previewCrypto(args: CryptoOrderArgs) {
    return this.call<any>("preview_crypto_order", { ...args });
  }
  placeCrypto(args: CryptoOrderArgs & { ref_id: string }) {
    return this.call<any>("place_crypto_order", { ...args });
  }
  cancelEquity(account: string, orderId: string) {
    return this.call<any>("cancel_equity_order", { account_number: account, order_id: orderId });
  }
}

export interface EquityOrderArgs {
  account_number: string;
  symbol: string;
  side: "buy" | "sell";
  type: "market" | "limit";
  quantity?: string;
  limit_price?: string;
  time_in_force?: "gfd" | "gtc";
  market_hours?: "regular_hours" | "extended_hours";
}

export interface CryptoOrderArgs {
  rhs_account_number: string;
  symbol: string;
  side: "buy" | "sell";
  type: "market" | "limit";
  quantity?: string;
  dollar_amount?: string;
  limit_price?: string;
  time_in_force?: "gtc";
}

export interface OptionOrderArgs {
  account_number: string;
  legs: { option_id: string; side: "buy" | "sell"; position_effect: "open" | "close"; ratio_quantity?: number }[];
  type: "limit";
  price: string;
  quantity: string;
  time_in_force?: "gfd" | "gtc";
}

export const robinhood = new RobinhoodMcp();

// ── tolerant readers for Robinhood payloads (shapes are documented loosely) ──

export function findNumber(obj: any, keys: string[]): number | null {
  if (obj == null || typeof obj !== "object") return null;
  for (const k of keys) {
    const v = obj[k];
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") {
      const n = findNumber(v, keys);
      if (n != null) return n;
    }
  }
  return null;
}

export function listOf(obj: any, keys: string[]): any[] {
  if (Array.isArray(obj)) return obj;
  for (const k of keys) if (Array.isArray(obj?.[k])) return obj[k];
  return [];
}

/** Robinhood replies wrap their payload in `data`. */
export const rhData = (reply: any) => (reply && typeof reply === "object" && "data" in reply ? reply.data : reply);

/** Robinhood last price for one symbol from a get_equity_quotes reply. */
export function rhQuotePrice(reply: any, symbol: string): number | null {
  const rows = listOf(rhData(reply), ["results", "quotes"]).map((r: any) => r?.quote ?? r);
  const row = rows.find((q: any) => String(q?.symbol ?? "").toUpperCase() === symbol.toUpperCase());
  if (!row) return null;
  const regular = Number(row.last_trade_price);
  const extended = row.last_non_reg_trade_price != null ? Number(row.last_non_reg_trade_price) : NaN;
  return Number.isFinite(regular) ? regular : Number.isFinite(extended) ? extended : null;
}

export function rhBook(reply: any, symbol: string): { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } | null {
  const rows = listOf(rhData(reply), ["books"]);
  const row = rows.find((b: any) => String(b?.symbol ?? "").toUpperCase() === symbol.toUpperCase());
  if (!row) return null;
  const side = (xs: any[]) =>
    (xs ?? [])
      .map((l: any) => ({ price: Number(l.price), size: Number(l.quantity) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0);
  const bids = side(row.bids).sort((a, b) => b.price - a.price);
  const asks = side(row.asks).sort((a, b) => a.price - b.price);
  return bids.length && asks.length ? { bids, asks } : null;
}

/** review_*_order: `order_checks` is {} when clean, else {alert_type, …_alert_details}. */
export function reviewAlerts(reply: any): string[] {
  const d = rhData(reply);
  const checks = d?.order_checks;
  if (!d || reply?.isError || reply?.error || d.error || d.success === false || d.approved === false || d.ok === false)
    return ["Broker did not approve this review"];
  const issues: string[] = [];
  for (const key of ["alerts", "warnings", "errors"]) {
    if (!(key in Object(d))) continue;
    if (!Array.isArray(d[key])) return ["Unrecognized broker " + key];
    for (const a of d[key]) issues.push(String(a?.message ?? a?.alert_type ?? a ?? "Broker warning"));
  }
  if (issues.length) return issues;
  if (!checks || typeof checks !== "object" || Array.isArray(checks))
    return ["Missing or malformed broker order checks"];
  return Object.keys(checks).length ? [String(checks.alert_type ?? "ALERT") + ": " + JSON.stringify(checks).slice(0, 240)] : [];
}

/** preview_crypto_order has no order_checks: a clean preview echoes the exact order it would create. */
export function cryptoPreviewAlerts(reply: any, want: { symbol: string; side: string; type: string }): string[] {
  const d = rhData(reply);
  if (!d || reply?.isError || reply?.error || d.error) return ["Broker did not approve this preview"];
  const o = d.order;
  if (!o || typeof o !== "object") return ["Missing crypto order preview"];
  if (String(o.currency_code ?? "").toUpperCase() !== want.symbol.toUpperCase().replace(/-USD$/, "") || o.side !== want.side || o.type !== want.type)
    return ["The crypto preview does not match this order"];
  if (o.state !== "new" || !(Number(o.quantity) > 0)) return ["Crypto preview state: " + String(o.state ?? "unknown")];
  const issues: string[] = [];
  for (const key of ["alerts", "warnings", "errors"]) for (const a of listOf(d[key], [])) issues.push(String(a?.message ?? a));
  return issues;
}

export interface RhAccount {
  account_number: string;
  rhs_account_number: string;
  type: string;
  agentic_allowed: boolean;
}

export function rhAccounts(reply: any): RhAccount[] {
  return listOf(rhData(reply), ["accounts"]).filter(Boolean).map((a: any) => ({
    account_number: String(a.account_number),
    rhs_account_number: String(a.rhs_account_number ?? ""),
    type: String(a.type ?? ""),
    agentic_allowed: a.agentic_allowed === true,
  }));
}

export interface RhPosition {
  symbol: string;
  quantity: number;
  avgCost: number | null;
  sellable: number;
}

export function rhPositions(reply: any): RhPosition[] {
  return listOf(rhData(reply), ["positions"]).filter(Boolean).map((p: any) => ({
    symbol: String(p.symbol),
    quantity: Number(p.quantity),
    avgCost: p.average_buy_price != null ? Number(p.average_buy_price) : null,
    sellable: Number(p.shares_available_for_sells ?? p.quantity),
  })).filter((p) => Number.isFinite(p.quantity) && p.quantity !== 0);
}

export interface RhPortfolio {
  total: number | null;
  cash: number | null;
  buyingPower: number | null;
  pendingDeposits: number | null;
  equityValue: number | null;
  optionsValue: number | null;
  cryptoValue: number | null;
  futuresValue: number | null;
}

export function rhPortfolio(reply: any): RhPortfolio {
  const d = rhData(reply) ?? {};
  const n = (x: any) => {
    const value = x && typeof x === "object" ? x.amount ?? x.value : x;
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
  };
  const bp = d.buying_power;
  return {
    total: n(d.total_value),
    cash: n(d.cash),
    buyingPower: n(bp && typeof bp === "object" ? bp.buying_power ?? bp.amount ?? bp.total ?? bp.value : bp),
    pendingDeposits: n(d.pending_deposits),
    equityValue: n(d.equity_value),
    optionsValue: n(d.options_value),
    cryptoValue: n(d.crypto_value),
    futuresValue: n(d.futures_value),
  };
}

/** Crypto mark price for a pair from get_crypto_quotes. */
export function rhCryptoPrice(reply: any, pair: string): number | null {
  const rows = listOf(rhData(reply), ["results", "quotes"]).map((r: any) => r?.quote ?? r);
  const want = pair.toUpperCase().replace("-", "");
  const row = rows.find((q: any) => String(q?.symbol ?? "").toUpperCase().replace("-", "") === want) ?? null;
  if (!row) return null;
  return findNumber(row, ["mark_price", "price", "last_trade_price"]);
}

export function rhCryptoPositions(reply: any): { symbol: string; quantity: number; avgCost: number | null }[] {
  return listOf(rhData(reply), ["positions", "results", "holdings"])
    .filter(Boolean)
    .map((p: any) => {
      const code = String(p.symbol ?? p.currency?.code ?? p.asset_code ?? "").toUpperCase().replace(/-?USD$/, "");
      const qty = Number(p.quantity ?? p.quantity_available ?? 0);
      const cost = p.average_cost ?? p.average_buy_price ?? (p.cost_bases?.[0] && Number(p.cost_bases[0].direct_cost_basis) / Number(p.cost_bases[0].direct_quantity));
      return { symbol: `${code}-USD`, quantity: qty, avgCost: cost != null && Number.isFinite(Number(cost)) ? Number(cost) : null };
    })
    .filter((p) => p.quantity > 0 && p.symbol !== "-USD");
}

export function rhPairs(reply: any): string[] {
  return listOf(rhData(reply), ["currency_pairs", "results", "pairs"])
    .filter((p: any) => p && p.tradability === "tradable")
    .map((p: any) => String(p.symbol ?? `${p.asset_currency?.code}-USD`).toUpperCase());
}

/** Option instrument UUID from get_option_instruments. */
export function rhOptionId(reply: any): string | null {
  const rows = listOf(rhData(reply), ["instruments", "results", "option_instruments"]);
  return rows[0]?.id ?? null;
}
