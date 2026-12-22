import Lab from "../src/pages/Lab";
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Analyst from "../src/pages/Analyst";
import Crypto from "../src/pages/Crypto";
import Futures from "../src/pages/Futures";
import Home from "../src/pages/Home";
import Ledger from "../src/pages/Ledger";
import Login from "../src/pages/Login";
import Market from "../src/pages/Market";
import NoshX from "../src/pages/NoshX";
import Options from "../src/pages/Options";
import Predictions from "../src/pages/Predictions";
import Settings from "../src/pages/Settings";
import Symbol from "../src/pages/Symbol";
import Transfers from "../src/pages/Transfers";

vi.mock("../src/lib/http", () => ({ getJson: vi.fn(), netFetch: vi.fn(), SourceError: Error }));
const go = () => {};
const screens = {
  Lab: <Lab/>,
  Analyst: <Analyst go={go} />,
  Crypto: <Crypto go={go} />,
  Futures: <Futures go={go} />,
  Home: <Home go={go} />,
  Ledger: <Ledger />,
  Login: <Login />,
  Market: <Market go={go} />,
  NoshX: <NoshX go={go} />,
  Predictions: <Predictions />,
  Options: <Options go={go} />,
  Settings: <Settings />,
  Symbol: <Symbol go={go} symbol="SPY" />,
  Transfers: <Transfers />,
};

for (const [name, screen] of Object.entries(screens)) {
  it("renders " + name + " before network data arrives", () => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    try {
      const html = renderToStaticMarkup(screen);
      expect(html.length).toBeGreaterThan(10);
      if (name === "Settings") expect(html.match(/Test checkout/g)).toHaveLength(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
