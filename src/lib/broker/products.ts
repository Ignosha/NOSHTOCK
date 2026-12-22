/** What this Robinhood connection can trade, read from the tools it actually offers. */
export function tradableProducts(tools: { name: string }[]): { label: string; ok: boolean }[] {
  const places = (what: RegExp) => tools.some((t) => /place/i.test(t.name) && what.test(t.name));
  return [
    { label: "Stocks", ok: places(/equity/i) },
    { label: "Options", ok: places(/option/i) },
    { label: "Crypto", ok: places(/crypto/i) },
    { label: "Predictions", ok: places(/event|predict/i) },
    { label: "Futures", ok: places(/future/i) },
  ];
}
