import "./urlCompat"; // Must run before any SDK evaluates.
import "./strictSchemas";
import React from "react";
import ReactDOM from "react-dom/client";

import "./styles.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);

function Recovery() {
  return <main role="alert" className="panel stack" style={{ margin: 40 }}>
    <h1 className="page-title">NOSHTOCK couldn’t start</h1>
    <p>Build {import.meta.env.VITE_BUILD_ID?.slice(0,10) ?? "local"}. Reload the desk. If this repeats, include this build ID when reporting the issue.</p>
    <button className="btn primary" onClick={() => window.location.reload()}>Reload desk</button>
  </main>;
}

class BootBoundary extends React.Component<{children: React.ReactNode}> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <Recovery /> : this.props.children; }
}

const timeout = window.setTimeout(() => root.render(<Recovery />), 15000);
import("./App").then(({default: App}) => {
  root.render(<React.StrictMode><BootBoundary><App /></BootBoundary></React.StrictMode>);
}, () => root.render(<Recovery />)).finally(() => clearTimeout(timeout));
