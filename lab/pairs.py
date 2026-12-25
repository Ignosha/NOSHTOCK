# Every open event closing within three weeks: which rung pairs and full sets does the app's rule accept, and do Kalshi's own rules agree?
import asyncio, aiohttp, time, collections, re
from common import *
async def main():
    net = Net(5); now = int(time.time()); g = collections.defaultdict(list); cur = ""
    async with aiohttp.ClientSession() as x:
        for _ in range(30):
            p = {"limit": 1000, "mve_filter": "exclude", "min_close_ts": now, "max_close_ts": now+21*86400}
            if cur: p["cursor"] = cur
            v = await net.get(x, f"{K}/markets", p)
            if not v: break
            for m in v["markets"]:
                if m["status"] in ("active", "open") and m.get("strike_type"): g[m["event_ticker"]].append(m)
            cur = v.get("cursor") or ""
            if not cur: break
        print("events", len(g), "contracts", sum(map(len, g.values())))
        pairs = []; dropped = collections.Counter(); kept = {}
        for e, ms in g.items():
            for kind, up in (("greater", 1), ("greater_or_equal", 1), ("less", 0), ("less_or_equal", 0)):
                L = collections.defaultdict(list)
                for m in ms:
                    if m["strike_type"] != kind: continue
                    f_, c_ = f(m.get("floor_strike")), f(m.get("cap_strike")); t = (m["title"]+" "+(m.get("yes_sub_title") or "")).lower()
                    if (f_ is None or c_ is not None) if up else (c_ is None or f_ is not None): dropped["odd limits "+kind] += 1; continue
                    if "exactly" in t or "between" in t: dropped["title "+kind] += 1; continue
                    L[re.sub(r"[0-9.]+$", "", m["ticker"])].append((f_ if up else -c_, m))
                for stem, q in L.items():
                    if len(q) < 2: continue
                    kept[e] = (kind, stem); q.sort(key=lambda a: a[0]); easy = None
                    for s, m in q:
                        a, b = f(m.get("yes_ask_dollars")), f(m.get("yes_bid_dollars"))
                        if easy and b and s != easy[0]: 
                            c = easy[1]+fee(easy[1])+1-b+fee(1-b)
                            if c < 1.01: pairs.append((c, e, easy[2]["ticker"], m["ticker"], easy[2]["title"], m["title"]))
                        if a and a < 1 and (not easy or a < easy[1]): easy = (s, a, m)
        print("left out", dict(dropped), "| events with a ladder", len(kept)); pairs.sort(key=lambda a: a[0])
        for p in pairs[:25]: print(f"  {p[0]:.3f}", *p[1:])
        ev = {}
        async def one(e):
            v = await net.get(x, f"{K}/events/{e}"); ev[e] = v and v["event"].get("mutually_exclusive")
        ask = list({p[1] for p in pairs}) + list(kept)[:400]
        await asyncio.gather(*[one(e) for e in dict.fromkeys(ask)])
        odd = [e for e in ev if ev[e]]; print("ladder events Kalshi marks as one winner only:", len(odd), "of", len(ev)); 
        for e in odd[:15]: print("  ", e, kept[e], [(m["ticker"], m["strike_type"], m["title"][:90]) for m in g[e][:3]])
        print("cheap pairs that survive Kalshi's flag:"); [print(f"  {p[0]:.3f}", *p[1:]) for p in pairs if not ev.get(p[1])]
asyncio.run(main())
