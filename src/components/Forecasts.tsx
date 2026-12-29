import { useEffect, useState } from "react";
import { Section, useAsync } from "./ui";
import { checkToken, forecastNote, forecastRecord, forecasts, TOKEN } from "../lib/agent/forecaster";
import { isDesktop, openExternal, secrets } from "../lib/native";
import { store } from "../lib/settings";

/** The Metaculus bot: what it said, how it scored, and the switch that lets it enter for real. */
export default function Forecasts() {
  useAsync(async () => Date.now(), [], 30_000); // Redraws with the newest results.
  const [s, setS] = useState(store.settings());
  const save = (x: Partial<typeof s>) => { const next = { ...store.settings(), ...x }; store.saveSettings(next); setS(next); };
  const [token, setToken] = useState("");
  const [saved, setSaved] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => { if (isDesktop()) secrets.get(TOKEN).then((t) => setSaved(!!t), () => undefined); }, []);
  const r = forecastRecord();
  const posting = s.forecastPost && saved;
  return (
    <Section title="Forecasting contests" aside={<span className={posting ? "v-GO" : "faint"}>{!s.forecasts ? "off" : posting ? "entering for real" : "practice"}</span>}>
      <p className="muted">Metaculus pays prizes to the best AI forecasting bots, and entering is free. This one researches open questions with your Claude account. {posting ? "It posts each forecast with its reasons." : "In practice it sends nothing and does at most 6 a day."}</p>
      <div className="line"><span><strong>{r.made} forecasts</strong>, {r.posted} posted<br /><span className="faint">{forecastNote()}</span></span>
        <span className="num">{r.average == null ? "none settled yet" : `${r.average >= 0 ? "+" : ""}${r.average.toFixed(0)} points on average`}<br /><span className="faint">{r.average == null ? "" : `${r.settled} settled; 0 is a blind guess, 100 is perfect`}</span></span></div>
      {forecasts().slice(-8).reverse().map((e) => <details key={e.id}>
        <summary className="line"><span>{e.title}<br /><span className="faint">{e.posted ? "posted" : "practice"} · {new Date(e.at).toLocaleString()}</span></span>
          <span className="num">{e.middle}<br /><span className="faint">{e.resolution == null ? "open" : `answer: ${e.resolution}${e.points == null ? "" : ` · ${e.points.toFixed(0)} points`}`}</span></span></summary>
        <p className="faint">{e.reasons}</p>
      </details>)}
      <div className="stack" style={{ marginTop: 12 }}>
        <label className="row"><input type="checkbox" checked={s.forecasts} onChange={(e) => save({ forecasts: e.target.checked })} /> Forecast open questions (uses some of your Claude plan)</label>
        <div className="row">
          <button className="btn" onClick={() => openExternal("https://www.metaculus.com/futureeval/participate/")}>1. Create a bot account</button>
          <input className="input" type="password" style={{ width: 240 }} placeholder={saved ? "Bot token saved" : "2. Paste the bot's token"} value={token} onChange={(e) => setToken(e.target.value)} />
          <button className="btn primary" disabled={!isDesktop() || !token.trim()} onClick={async () => {
            setMsg("Checking…");
            try { const name = await checkToken(token.trim()); await secrets.set(TOKEN, token.trim()); setToken(""); setSaved(true); setMsg(`✓ Saved for ${name}`); } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
          }}>Check and save</button>
          {saved && <button className="btn ghost" onClick={async () => { await secrets.remove(TOKEN); save({ forecastPost: false }); setSaved(false); setMsg("Removed. Practice only."); }}>Remove</button>}
          <span role="status">{msg}</span>
        </div>
        <label className="row"><input type="checkbox" checked={s.forecastPost} disabled={!saved} onChange={(e) => save({ forecastPost: e.target.checked })} /> 3. Enter for real: post every forecast from my bot account</label>
        <span className="faint">The rules need you to be 18 or older and to run only one bot, and nobody may change its forecasts. The token stays in the macOS keychain.</span>
      </div>
    </Section>
  );
}
