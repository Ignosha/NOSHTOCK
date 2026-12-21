/**
 * Paper venue: simulated cash, real live prices. Fills happen at the live
 * quote read at decision time (limit orders only when marketable), so the
 * desk can run the whole loop — research, gate, execution, exits — before
 * any real money is involved.
 */
export interface PaperPosition {
  symbol: string;
  instrument: "equity" | "option" | "crypto";
  occ?: string;
  quantity: number;
  avgCost: number; // per share / per contract premium
  openedAt: number;
  stop: number | null;
  target: number | null;
  highWater: number;
}

export interface PaperFill {
  t: number;
  symbol: string;
  occ?: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  realized: number;
  receipt: string;
}

export interface PaperBook {
  startingCash: number;
  cash: number;
  positions: PaperPosition[];
  fills: PaperFill[];
}

const KEY = "noshtock.paper";

export const paper = {
  book(): PaperBook {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      /* fall through */
    }
    return { startingCash: 10_000, cash: 10_000, positions: [], fills: [] };
  },
  save(b: PaperBook) {
    localStorage.setItem(KEY, JSON.stringify(b));
    window.dispatchEvent(new Event("noshtock:paper"));
  },
  /** Add or withdraw simulated cash: the paper venue's stand-in for a bank transfer. */
  transfer(amount: number) {
    const b = paper.book();
    if (amount < 0 && -amount > b.cash) throw new Error(`Paper cash is only $${b.cash.toFixed(2)}`);
    b.cash += amount;
    b.startingCash += amount;
    paper.save(b);
    return b;
  },
  reset(startingCash: number) {
    paper.save({ startingCash, cash: startingCash, positions: [], fills: [] });
  },
  key(p: { symbol: string; occ?: string }) {
    return p.occ ?? p.symbol;
  },
  fill(opts: {
    symbol: string;
    instrument: "equity" | "option" | "crypto";
    occ?: string;
    side: "buy" | "sell";
    quantity: number;
    price: number;
    receipt: string;
    stop?: number | null;
    target?: number | null;
  }): PaperFill {
    const b = paper.book();
    const mult = opts.instrument === "option" ? 100 : 1;
    const cost = opts.quantity * opts.price * mult;
    const k = opts.occ ?? opts.symbol;
    let pos = b.positions.find((p) => paper.key(p) === k);
    let realized = 0;
    if (opts.side === "buy") {
      if (cost > b.cash + 1e-6) throw new Error(`Paper cash $${b.cash.toFixed(2)} is short of $${cost.toFixed(2)}`);
      b.cash -= cost;
      if (pos) {
        pos.avgCost = (pos.avgCost * pos.quantity + opts.price * opts.quantity) / (pos.quantity + opts.quantity);
        pos.quantity += opts.quantity;
        if (opts.stop != null) pos.stop = opts.stop;
        if (opts.target != null) pos.target = opts.target;
      } else {
        pos = {
          symbol: opts.symbol,
          instrument: opts.instrument,
          occ: opts.occ,
          quantity: opts.quantity,
          avgCost: opts.price,
          openedAt: Date.now(),
          stop: opts.stop ?? null,
          target: opts.target ?? null,
          highWater: opts.price,
        };
        b.positions.push(pos);
      }
    } else {
      if (!pos || pos.quantity + 1e-9 < opts.quantity) throw new Error(`Paper position in ${k} is smaller than ${opts.quantity}`);
      b.cash += cost;
      realized = (opts.price - pos.avgCost) * opts.quantity * mult;
      pos.quantity -= opts.quantity;
      if (pos.quantity <= 1e-9) b.positions = b.positions.filter((p) => p !== pos);
    }
    const f: PaperFill = { t: Date.now(), symbol: opts.symbol, occ: opts.occ, side: opts.side, quantity: opts.quantity, price: opts.price, realized, receipt: opts.receipt };
    b.fills.push(f);
    paper.save(b);
    return f;
  },
  /** Ratchet the high-water mark used by the trailing stop. */
  mark(key: string, price: number) {
    const b = paper.book();
    const p = b.positions.find((x) => paper.key(x) === key);
    if (p && price > p.highWater) {
      p.highWater = price;
      paper.save(b);
    }
  },
};
