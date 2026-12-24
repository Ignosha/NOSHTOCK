/** The person's phone, through the free ntfy app. Off until they turn it on. */
import { invoke } from "@tauri-apps/api/core";
import { isDesktop } from "./native";
import { store } from "./settings";

const LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/** 80 random bits: it cannot be guessed, and is short enough to type. */
export function newTopic(random: (n: Uint8Array) => Uint8Array = (n) => crypto.getRandomValues(n)): string {
  return `noshtock-${[...random(new Uint8Array(16))].map((b) => LETTERS[b % 32]).join("")}`;
}

export const phoneOn = (): boolean => isDesktop() && !!store.settings().phoneTopic;

export async function tellPhone(title: string, text: string, buttons: { label: string; says: string }[] = []): Promise<void> {
  if (phoneOn()) await invoke("phone_send", { topic: store.settings().phoneTopic, title, text, buttons });
}

export const phoneAnswers = (since: number) => invoke<string[]>("phone_answers", { topic: store.settings().phoneTopic, since });

/** `approve <id>` or `reject <id>`, and nothing else. */
export function readAnswer(text: string): { yes: boolean; id: string } | null {
  const m = /^(approve|reject) ([A-Za-z0-9-]{8,64})$/.exec(text.trim());
  return m ? { yes: m[1] === "approve", id: m[2]! } : null;
}
