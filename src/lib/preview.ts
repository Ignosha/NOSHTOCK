import { isDesktop } from "./native";

export function isHostedPreview(): boolean {
  return !isDesktop() && typeof window !== "undefined" && typeof (window as any).claude?.use === "function";
}
