/**
 * Network access. In the desktop app every request goes through the Tauri
 * HTTP plugin, which runs in Rust, is limited to the hosts listed in
 * src-tauri/capabilities/default.json and is not subject to browser CORS.
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { isDesktop } from "./native";

export const netFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  isDesktop() ? tauriFetch(input as string | URL | Request, init) : fetch(input, init)) as typeof fetch;

export class SourceError extends Error {
  constructor(public source: string, message: string, public status?: number) {
    super(`${source}: ${message}`);
  }
}

export async function getJson<T>(source: string, url: string, headers?: Record<string, string>): Promise<T> {
  let res: Response;
  try {
    res = await netFetch(url, { headers: { Accept: "application/json", ...headers } });
  } catch (e) {
    throw new SourceError(source, `unreachable (${(e as Error).message})`);
  }
  if (!res.ok) throw new SourceError(source, `HTTP ${res.status}`, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new SourceError(source, "reply was not JSON");
  }
}
