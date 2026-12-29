/** A signal that gives up after `ms`. The built-in version is missing on Macs with an older Safari. */
export function within(ms: number): AbortSignal {
  const c = new AbortController();
  setTimeout(() => c.abort(new Error("It took too long to answer.")), ms);
  return c.signal;
}
