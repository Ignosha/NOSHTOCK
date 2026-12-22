// Whole cents and millionths of a share. Never round a buy above its budget.
export function budgetShares(amount: string, limit: string): number {
  const cents = (s: string) => {
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return 0n;
    const [whole, fraction = ""] = s.split(".");
    return BigInt(whole + fraction.padEnd(2, "0"));
  };
  const price = cents(limit);
  if (!price) return 0;
  const units = cents(amount) * 1000000n / price;
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) return 0;
  const shares = Number(units) / 1e6;
  return BigInt(Math.round(shares * 1e6)) === units ? shares : 0;
}

export function reserveIntent(id: string, storage: Storage): boolean {
  if (!id) return false;
  const key = "noshtock.submitted." + id;
  if (storage.getItem(key) !== null) return false;
  storage.setItem(key, String(Date.now()));
  return true;
}
