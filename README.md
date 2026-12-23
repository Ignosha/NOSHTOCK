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
| Futures | Live front-month prices, plus Kalshi perpetual futures by hand or automatically (Bitcoin, long or short with its 100-day trend). Paper until you add a Kalshi key and turn real futures on. The Robinhood MCP has no futures order tools. |
| Nosh X | The desk's own AI, running on Claude. Chat with it about any stock, coin, option or your account; it reads live data through the desk's tools, proposes trades only through the gate, and learns from its measured track record. |
| Autopilot | Nosh X researches the best names from the full-market sweep each cycle and proposes trades. Autonomy is Observe, Propose (you approve) or Autopilot. |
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

## Nosh X on your Claude account

Nosh X can run on your own Claude subscription instead of an API key:

1. Install Claude Code and run `claude` once to sign in with your Claude account.
2. In Settings → Nosh X engine, choose **Your Claude account** (the default).

How it connects: when you message Nosh X, the desk starts a private MCP server on `127.0.0.1` (random port, new secret token each launch) and runs `claude -p` with that server attached. Claude Code can call only the desk tools (quotes, quant scores, dossiers, options, crypto, account, policy, ledger, track record, lessons, `propose_trade`) plus web search and fetch. Shell and file tools are blocked. Usage counts against your Claude plan's limits.

How it learns: every research proposal and trade is in the ledger. Nosh X's track record is measured from it: each call is scored against SPY over the same days, and trades are marked to the live price or matched to later sells. That record, plus lessons Nosh X saves after reviewing it, goes into every chat and every autopilot cycle.

With an API key instead, Nosh X runs the same tools over the Messages API.

## Installing a build

Pushes to main that change code and manual runs produce one unsigned Mac installer. In Actions → Build desktop app → Artifacts download **NOSHTOCK-macOS-Universal-Intel-Apple-Silicon**. Unzip it and open the DMG. The build checks both architectures inside the mounted image. SHA256SUMS.txt records the image checksum. The installer has no Developer ID signature or notarization. Verify the build source before installing.

Windows and Linux remain available for local builds. See Setup below.

## Testing Nosh X auto-trading

Start on Paper. Nothing touches real money until you switch the venue to Robinhood yourself.

1. Settings: venue **Paper**, Nosh X engine **Your Claude account** (sign in with `claude` first), and an SEC contact email.
2. All stocks → start the market sweep, so Nosh X has candidates. Or set Autopilot → Universe to your watchlist.
3. Nosh X page → **Run one test cycle now**. With autonomy on *propose*, orders wait for you on the Autopilot page; you can see each gate verdict and approve or reject.
4. When you're happy, **Let Nosh X trade automatically**. It runs every N minutes and sends GO orders on the paper account. Watch the activity list, the Portfolio page and the Ledger.
5. Ask Nosh X in chat to review its track record after a few days of paper trading.
6. Only then consider switching the venue to Robinhood. The confirmation names the live account, and the kill switch in the title bar stops everything at once.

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

1. SEC contact email for EDGAR requests.
2. Sign in to Claude Code (`claude`) for Nosh X, or save an API key.
3. Connect Robinhood (OAuth in your browser) and choose the agentic account. Leave the venue on Paper until you've watched it work.

For a universal Mac build install both targets with `rustup target add x86_64-apple-darwin aarch64-apple-darwin` and run `npm run tauri:build -- --target universal-apple-darwin`. Build a host binary with `npm run tauri:build`. Linux builds need the WebKitGTK 4.1 development packages.

## Checks

```bash
npm run typecheck && npm test
```

```bash
cd src-tauri && cargo test && cargo build --example bridge_echo
```

## Limits

- Futures orders go to Kalshi with your own key; Robinhood's agent MCP doesn't expose futures orders.
- Only US-listed securities and Robinhood-supported crypto pairs can be traded. Anything else is research only.
- The free sources are keyless and rate-limited (CoinGecko allows about 30 calls a minute). The full-market sweep paces itself and resumes where it stopped.
- Options quotes from Cboe are delayed; the gate checks freshness before using them.

## NOSHTOCK Connect (for Claude's desktop app)

`connect/` holds a small MCP server that lets a Claude chat talk to the NOSHTOCK app running on the same computer. A chat can read the account, holdings, activity, Kalshi bets and the reasons behind each decision. It can pause buying, stop all trading, protect a holding from automatic selling, and put a trade up for approval. **It cannot send an order or turn trading on.** A suggested trade waits on the Autopilot page until a person presses Approve, whatever mode Autopilot is in, and lapses after a day.

`noshtock_research` works without the app: the desk's quant signal for a US stock and a walk-forward backtest against holding it, from Yahoo Finance's free daily history.

**Install:** download `NOSHTOCK-Connect.mcpb` from the [latest release](https://github.com/Ignosha/NOSHTOCK/releases/latest) and double-click it. Claude's desktop app offers to install it. Then ask a chat "What is NOSHTOCK doing?". Turn the link off under Settings, Claude chats.

**How it connects:** the app opens a port on 127.0.0.1 with a new random token each launch, and writes both to `chat-link.json` in its data folder, readable only by you. Account numbers are masked in every reply.

**Build it yourself:** `npm run build:connect` writes `dist-connect/NOSHTOCK-Connect.mcpb`. The build compiles the app's own `src/lib/quant` code into the bundle, so its signal always matches the desk's.
