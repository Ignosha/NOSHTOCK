// Builds dist-connect/NOSHTOCK-Connect.mcpb from connect/ and the app's quant code.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";

const stage = "dist-connect/stage";
rmSync("dist-connect", { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
await build({ entryPoints: ["connect/server.mjs"], bundle: true, platform: "node", target: "node18", format: "cjs", outfile: `${stage}/server.cjs`, legalComments: "none" });
cpSync("connect/manifest.json", `${stage}/manifest.json`);
const mcpb = process.platform === "win32" ? "mcpb.cmd" : "mcpb";
execFileSync(mcpb, ["validate", `${stage}/manifest.json`], { stdio: "inherit", shell: process.platform === "win32" });
execFileSync(mcpb, ["pack", stage, "dist-connect/NOSHTOCK-Connect.mcpb"], { stdio: "inherit", shell: process.platform === "win32" });
