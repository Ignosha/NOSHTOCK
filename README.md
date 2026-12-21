# NOSHTOCK

A desktop quant trading desk (Tauri v2 + React). Claude researches stocks, ETFs, options and crypto and proposes trades. A deterministic gate decides GO / HOLD / NO-GO, and orders go to a **paper** account or to your **live Robinhood** account through Robinhood's agent MCP (`https://agent.robinhood.com/mcp/trading`). Every decision and fill is written to a hash-chained ledger.

The design follows noshashi's Ledger Desk look, mixed with Robinhood's green/orange market colours.

## What's in it

| Area | What it does |
|---|---|
| Portfolio | Equity, cash, positions and latest decisions for the active venue (Paper or Live). |
| All stocks | Every US-listed stock and ETF from the Nasdaq Trader symbol directory, plus a resumable full-market quant sweep. |
| Crypto | Every coin in CoinGecko's public directory, ranked by market cap with search. Coins Robinhood can trade for your account are marked. |
| Symbol | Live chart, 7-factor quant score, walk-forward backtest, SEC issuer read, options read, headlines, ask-the-analyst and an order ticket that runs through the gate. Global tickers (e.g. `7203.T`, `VOD.L`) can be researched; they can't be traded. |
| Options | Cboe delayed chains, expected move, payoff chart and option tickets. |
| Futures | Front-month contracts across indexes, rates, energy, metals, grains and FX. Research only: the Robinhood MCP has no futures order tools. |
| Analyst | Claude (API key or the Claude CLI) researches with web search and returns a structured proposal. Autonomy is Observe, Propose (you approve) or Autopilot. |
| Transfers | Live: Robinhood cash, buying power and pending deposits, plus a button to Robinhood's own deposit screen for ACH, debit card and Apple Pay. Paper: add or withdraw simulated cash, recorded in the ledger. |
| Ledger | Hash-chained JSONL of every decision, execution and paper funding event, with chain verification, export and receipt re-checks. |

## Data: live only, free sources

No market data is made up. If a source can't be reached, the screen says **unfilled** and the gate refuses to trade on it.

- Yahoo Finance chart and search API: stocks, ETFs, indexes, futures, crypto pairs, global tickers.
- Cboe delayed options quotes (`cdn.cboe.com`).
- SEC EDGAR company facts. Requires a contact email you enter in Settings, as SEC asks for one.
- Nasdaq Trader symbol directory: the full US listing universe.
- CoinGecko public API (no key): every listed crypto asset.
- Robinhood agent MCP, when connected: quotes, level 2 book, positions, order review and placement.

## Paper vs live

- **Paper**: simulated cash. Orders fill at the live quote read at the moment of execution. Labelled "Paper · simulated cash" everywhere.
- **Live (Robinhood)**: real money. Requires an agentic-enabled Robinhood account selected in Settings. Labelled "Live · Robinhood · real money".

### Deposits (ACH, Apple Pay)

Robinhood's agent MCP has no money-movement tools, so the desk cannot start a deposit or withdrawal and never handles bank, card or Apple Pay details. The Transfers page shows your live cash and pending deposits and opens Robinhood's own transfer screen, where Robinhood offers bank (ACH), debit card and Apple Pay deposits.

## Safety model (noshashi principles)

- The AI proposes; the deterministic gate decides. NO-GO is never sent. HOLD is sent only on a person's explicit override.
- Rules include the kill switch, allow/deny lists, data freshness, multi-source price agreement, market session, notional and weight caps, trades per day, open-position cap, daily-loss breaker, entry quality, quoted-vs-fillable liquidity, option risk caps and the broker's own order review.
- Each decision gets a SHA-256 receipt over canonical JSON of its inputs, policy hash and verdict.
- Secrets (Anthropic key, Robinhood OAuth tokens) live in the OS keychain only.

## Setup

```bash
npm install
```

```bash
npm run tauri:dev
```

Then in Settings:

1. Analyst engine: paste an Anthropic API key (stored in the keychain) or point to the `claude` CLI.
2. SEC contact email for EDGAR requests.
3. Connect Robinhood (OAuth in your browser) and choose the agentic account. Leave the venue on Paper until you've watched it work.

Build a release binary with `npm run tauri:build`. Linux builds need the WebKitGTK 4.1 development packages.

## Checks

```bash
npm run typecheck && npm test
```

```bash
cd src-tauri && cargo test
```

## Limits

- Futures are research only; Robinhood's agent MCP doesn't expose futures orders.
- Only US-listed securities and Robinhood-supported crypto pairs can be traded. Anything else is research only.
- The free sources are keyless and rate-limited (CoinGecko allows about 30 calls a minute). The full-market sweep paces itself and resumes where it stopped.
- Options quotes from Cboe are delayed; the gate checks freshness before using them.
