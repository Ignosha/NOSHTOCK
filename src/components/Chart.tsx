/**
 * Price line in the brokerage manner: one line, coloured by whether the
 * period is up or down, a dotted baseline at the reference price, and a
 * crosshair that reads the exact value and time. Monochrome otherwise.
 */
import { useMemo, useRef, useState } from "react";
import { fmt } from "./ui";

export interface Point {
  t: number;
  v: number;
}

export function LineChart({
  points,
  baseline,
  height = 260,
  onHover,
  intraday,
  color,
  secondary,
}: {
  points: Point[];
  baseline?: number | null;
  height?: number;
  onHover?: (p: Point | null) => void;
  intraday?: boolean;
  color?: string;
  secondary?: Point[];
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 1000;
  const H = height;
  const pad = { t: 14, b: 18, r: 56, l: 0 };

  const geo = useMemo(() => {
    if (points.length < 2) return null;
    const all = [...points.map((p) => p.v), ...(secondary ?? []).map((p) => p.v), ...(baseline != null ? [baseline] : [])];
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const span = hi - lo;
    lo -= span * 0.06;
    hi += span * 0.06;
    const x = (i: number, n = points.length) => pad.l + (i / (n - 1)) * (W - pad.l - pad.r);
    const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
    const d2 = secondary && secondary.length > 1 ? secondary.map((p, i) => `${i ? "L" : "M"}${x(i, secondary.length).toFixed(1)},${y(p.v).toFixed(1)}`).join("") : null;
    const ticks = [hi - (hi - lo) * 0.06, (hi + lo) / 2, lo + (hi - lo) * 0.06];
    return { x, y, d, d2, lo, hi, ticks };
  }, [points, baseline, H, secondary]);

  if (!geo) return <div className="empty" style={{ height }}>Not enough data points to draw.</div>;
  const first = baseline ?? points[0].v;
  const last = points.at(-1)!.v;
  const stroke = color ?? (last >= first ? "var(--up)" : "var(--down)");
  const hp = hover != null ? points[hover] : null;

  function move(e: React.MouseEvent) {
    const r = ref.current!.getBoundingClientRect();
    const fx = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((fx - pad.l) / (W - pad.l - pad.r)) * (points.length - 1));
    const k = Math.max(0, Math.min(points.length - 1, i));
    setHover(k);
    onHover?.(points[k]);
  }

  const gid = `g${Math.round(first * 1000) % 99991}${points.length}`;
  const lastX = (geo.x(points.length - 1) / W) * 100;
  const lastY = (geo.y(last) / H) * 100;
  const area = `${geo.d}L${geo.x(points.length - 1).toFixed(1)},${H - pad.b}L${geo.x(0).toFixed(1)},${H - pad.b}Z`;

  return (
    <div className="chart-wrap" style={{ height: H }}>
      {hp && (
        <div className="chart-tip" style={{ left: `${(geo.x(hover!) / W) * 100}%` }}>
          {intraday ? new Date(hp.t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : new Date(hp.t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}
        </div>
      )}
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        width="100%"
        height={H}
        onMouseMove={move}
        onMouseLeave={() => {
          setHover(null);
          onHover?.(null);
        }}
        role="img"
        aria-label={`Price line from ${fmt.num(points[0].v)} to ${fmt.num(last)}`}
      >
        <defs>
          <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity={0.28} />
            <stop offset="100%" stopColor={stroke} stopOpacity={0} />
          </linearGradient>
        </defs>
        {baseline != null && <line x1={0} x2={W - pad.r} y1={geo.y(baseline)} y2={geo.y(baseline)} stroke="var(--faint)" strokeDasharray="2 5" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
        {geo.ticks.map((v, i) => (
          <text key={i} x={W - 4} y={geo.y(v) + 4} textAnchor="end" fontSize={11} fill="var(--faint)" fontFamily="var(--font-mono)" style={{ fontVariantNumeric: "tabular-nums" }}>
            {v >= 1000 ? fmt.compact(v) : v.toFixed(2)}
          </text>
        ))}
        <path key={`a${geo.d.length}${first}`} className="chart-area" d={area} fill={`url(#${gid})`} />
        {geo.d2 && <path d={geo.d2} fill="none" stroke="var(--faint)" strokeWidth={1.25} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />}
        <path key={`l${geo.d.length}${first}`} className="chart-line" pathLength={1} d={geo.d} fill="none" stroke={stroke} strokeWidth={2.25} vectorEffect="non-scaling-stroke" strokeLinejoin="round" style={{ filter: `drop-shadow(0 0 6px ${stroke})` }} />
        {hp && <line x1={geo.x(hover!)} x2={geo.x(hover!)} y1={pad.t} y2={H - pad.b} stroke="var(--faint)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
      </svg>
      {hp ? (
        <span className="chart-dot" style={{ left: `${(geo.x(hover!) / W) * 100}%`, top: `${(geo.y(hp.v) / H) * 100}%`, background: stroke }} />
      ) : (
        <span className="chart-dot live" style={{ left: `${lastX}%`, top: `${lastY}%`, background: stroke, color: stroke }} />
      )}
    </div>
  );
}

export function Spark({ values, width = 64, height = 26, up }: { values: number[]; width?: number; height?: number; up?: boolean }) {
  if (values.length < 2) return <svg width={width} height={height} />;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const d = values.map((v, i) => `${i ? "L" : "M"}${((i / (values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - lo) / (hi - lo || 1)) * (height - 4)).toFixed(1)}`).join("");
  const isUp = up ?? values.at(-1)! >= values[0];
  return (
    <svg width={width} height={height} aria-hidden>
      <path d={d} fill="none" stroke={isUp ? "var(--up)" : "var(--down)"} strokeWidth={1.5} />
    </svg>
  );
}

/** Payoff at expiry for a long single-leg option. */
export function Payoff({ type, strike, premium, spot, width = 320, height = 140 }: { type: "call" | "put"; strike: number; premium: number; spot: number; width?: number; height?: number }) {
  const lo = Math.min(spot, strike) * 0.75;
  const hi = Math.max(spot, strike) * 1.25;
  const pnl = (s: number) => (type === "call" ? Math.max(0, s - strike) : Math.max(0, strike - s)) * 100 - premium * 100;
  const xs = Array.from({ length: 81 }, (_, i) => lo + ((hi - lo) * i) / 80);
  const ys = xs.map(pnl);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys, 1);
  const X = (s: number) => ((s - lo) / (hi - lo)) * width;
  const Y = (v: number) => 8 + (1 - (v - ymin) / (ymax - ymin)) * (height - 16);
  const d = xs.map((s, i) => `${i ? "L" : "M"}${X(s).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  const be = type === "call" ? strike + premium : strike - premium;
  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Payoff at expiry, breakeven ${be.toFixed(2)}`}>
      <line x1={0} x2={width} y1={Y(0)} y2={Y(0)} stroke="var(--rule)" />
      <line x1={X(spot)} x2={X(spot)} y1={0} y2={height} stroke="var(--faint)" strokeDasharray="2 4" />
      <path d={d} fill="none" stroke="var(--text)" strokeWidth={1.5} />
      <text x={X(be) + 4} y={Y(0) - 4} fontSize={10} fill="var(--faint)" fontFamily="var(--font-mono)">BE {be.toFixed(2)}</text>
      <text x={4} y={height - 4} fontSize={10} fill="var(--faint)" fontFamily="var(--font-mono)">max loss {fmt.usd(premium * 100)}</text>
    </svg>
  );
}
