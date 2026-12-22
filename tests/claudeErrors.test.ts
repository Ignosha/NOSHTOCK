import { expect, it } from "vitest";
import { explainClaude, trimHistory } from "../src/lib/agent/key";

const api = (status: number, message = "x") => Object.assign(new Error(message), { status });

it("turns Claude failures into the fix", () => {
  expect(explainClaude(api(401)).message).toMatch(/rejected the API key/);
  expect(explainClaude(api(400, "Your credit balance is too low")).message).toMatch(/no credit/);
  expect(explainClaude(api(429)).message).toMatch(/rate limit/);
  expect(explainClaude("could not start `claude`: No such file or directory (os error 2)").message).toMatch(/not installed/);
  expect(explainClaude(new Error("Not logged in · Please run /login")).message).toMatch(/not signed in/);
  expect(explainClaude(new Error("something new")).message).toBe("something new");
});
it("never starts a trimmed chat on a tool result", () => {
  const turn = [{ role: "user", content: "q" }, { role: "assistant", content: [{}] }, { role: "user", content: [{ type: "tool_result" }] }, { role: "assistant", content: [{}] }];
  const kept = trimHistory(Array.from({ length: 15 }, () => turn).flat(), 39);
  expect(kept[0].content).toBe("q");
  expect(kept.length).toBeLessThanOrEqual(39);
});
