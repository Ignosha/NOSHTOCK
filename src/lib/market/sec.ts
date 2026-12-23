/**
 * SEC EDGAR XBRL company facts (free, official). The equity analogue of
 * NOSHASHI's issuer-authority reading: what can the issuer still do to
 * holders? Here: dilute them (share-count growth) and how long the cash lasts.
 *
 * The SEC asks automated clients to identify themselves with a contact
 * address in the User-Agent. The person sets it in Settings; without it the
 * reading stays unfilled rather than sending an anonymous request.
 */
import { getJson, SourceError } from "../http";

const SOURCE = "SEC EDGAR";

interface TickerMap {
  [k: string]: { cik_str: number; ticker: string; title: string };
}

interface FactUnit {
  end: string;
  val: number;
  form: string;
  fy: number;
  fp: string;
  filed: string;
  start?: string;
}

interface CompanyFacts {
  entityName: string;
  facts: Record<string, Record<string, { units: Record<string, FactUnit[]> }>>;
}

export interface IssuerReading {
  cik: string;
  name: string;
  sharesNow: { val: number; end: string } | null;
  sharesYearAgo: { val: number; end: string } | null;
  dilutionYoY: number | null;
  cash: { val: number; end: string } | null;
  operatingCashFlowTTM: number | null;
  runwayYears: number | null;
  netIncomeTTM: number | null;
  readAt: number;
  source: string;
}

let tickerCache: TickerMap | null = null;

export function headers(contact: string) {
  return { "User-Agent": `NOSHTOCK desktop research ${contact}` };
}

export async function cikFor(ticker: string, contact: string): Promise<{ cik: string; title: string }> {
  if (!tickerCache) tickerCache = await getJson<TickerMap>(SOURCE, "https://www.sec.gov/files/company_tickers.json", headers(contact));
  const t = ticker.toUpperCase().replace("-", ".");
  const hit = Object.values(tickerCache).find((x) => x.ticker.toUpperCase().replace("-", ".") === t);
  if (!hit) throw new SourceError(SOURCE, `${ticker} is not an SEC registrant (ETF, fund or foreign issuer?)`);
  return { cik: String(hit.cik_str).padStart(10, "0"), title: hit.title };
}

function series(facts: CompanyFacts, ns: string, tag: string, unit: string): FactUnit[] {
  return facts.facts?.[ns]?.[tag]?.units?.[unit] ?? [];
}

function latest(units: FactUnit[]): FactUnit | null {
  return units.length ? [...units].sort((a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed)).at(-1)! : null;
}

function nearest(units: FactUnit[], targetMs: number): FactUnit | null {
  let best: FactUnit | null = null;
  for (const u of units) {
    const d = Math.abs(Date.parse(u.end) - targetMs);
    if (!best || d < Math.abs(Date.parse(best.end) - targetMs)) best = u;
  }
  return best;
}

/** Latest annual (FY) duration value, or the sum of the last four quarters when fresher. */
function ttm(units: FactUnit[]): number | null {
  const annual = units.filter((u) => u.fp === "FY" && u.form.startsWith("10-K") && u.start);
  const a = latest(annual);
  return a ? a.val : null;
}

export async function issuerReading(ticker: string, contact: string): Promise<IssuerReading> {
  if (!contact || !contact.includes("@")) {
    throw new SourceError(SOURCE, "set a contact email in Settings (the SEC requires one for automated requests)");
  }
  const { cik, title } = await cikFor(ticker, contact);
  const f = await getJson<CompanyFacts>(SOURCE, `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, headers(contact));

  const shares = series(f, "dei", "EntityCommonStockSharesOutstanding", "shares");
  const now = latest(shares);
  const ago = now ? nearest(shares, Date.parse(now.end) - 365 * 86_400_000) : null;
  const yearAgoValid = ago && now && Math.abs(Date.parse(now.end) - Date.parse(ago.end) - 365 * 86_400_000) < 120 * 86_400_000;

  const cashU =
    series(f, "us-gaap", "CashAndCashEquivalentsAtCarryingValue", "USD").length > 0
      ? series(f, "us-gaap", "CashAndCashEquivalentsAtCarryingValue", "USD")
      : series(f, "us-gaap", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "USD");
  const cash = latest(cashU);
  const ocf = ttm(series(f, "us-gaap", "NetCashProvidedByUsedInOperatingActivities", "USD"));
  const ni = ttm(series(f, "us-gaap", "NetIncomeLoss", "USD"));

  return {
    cik,
    name: f.entityName ?? title,
    sharesNow: now ? { val: now.val, end: now.end } : null,
    sharesYearAgo: yearAgoValid && ago ? { val: ago.val, end: ago.end } : null,
    dilutionYoY: yearAgoValid && ago && now ? (now.val - ago.val) / ago.val : null,
    cash: cash ? { val: cash.val, end: cash.end } : null,
    operatingCashFlowTTM: ocf,
    runwayYears: cash && ocf != null && ocf < 0 ? cash.val / -ocf : null,
    netIncomeTTM: ni,
    readAt: Date.now(),
    source: SOURCE,
  };
}

export interface Filing {
  form: string;
  filed: string;
}

/** Forms a company files to sell new stock or bonds. S-3ASR is left out: large companies keep one open as routine. */
const SELLING = /^(S-1|S-3|F-1|F-3|424B[1345])(\/A)?$/;
export function sellingForms(recent: { form: string[]; filingDate: string[] }, since: string): Filing[] {
  return recent.form.map((form, i) => ({ form, filed: recent.filingDate[i] ?? "" })).filter((f) => SELLING.test(f.form) && f.filed >= since);
}

const offeringCache = new Map<string, { at: number; list: Filing[] }>();
/** Filings to sell securities in the last 90 days. */
export async function offerings(ticker: string, contact: string): Promise<Filing[]> {
  const hit = offeringCache.get(ticker);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.list;
  const { cik } = await cikFor(ticker, contact);
  const r = await getJson<{ filings: { recent: { form: string[]; filingDate: string[] } } }>(SOURCE, `https://data.sec.gov/submissions/CIK${cik}.json`, headers(contact));
  const list = sellingForms(r.filings.recent, new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10));
  offeringCache.set(ticker, { at: Date.now(), list });
  return list;
}
