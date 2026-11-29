import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseStreamLine, type ProgressEvent } from "../src/stream.ts";

async function readEvents(kind: "claude" | "agy", name: string): Promise<(ProgressEvent | null)[]> {
  const text = await Bun.file(join(import.meta.dir, "fixtures", name)).text();
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => parseStreamLine(kind, line));
}

describe("parseStreamLine", () => {
  test("claude stream fixture", async () => {
    const events = (await readEvents("claude", "claude-stream.jsonl")).filter((e) => e !== null);
    expect(events.map((e) => e.kind)).toEqual(["session", "tool", "text", "result"]);
    expect(events[0]!.sessionId).toBe("92431554-969c-499e-b15d-5c00c8d0822a");
    expect(events[1]!.text).toBe("Bash: echo probe-hi");
    expect(events[2]!.text).toBe("DONE");
    expect(events[3]!.text).toBe("DONE");
  });

  test("claude hook, rate limit and tool result lines give null", async () => {
    const all = await readEvents("claude", "claude-stream.jsonl");
    // ordre : init, tool_use, hook_started, rate_limit_event, tool_result, texte, résultat
    expect(all[2]).toBeNull();
    expect(all[3]).toBeNull();
    expect(all[4]).toBeNull();
  });

  test("agy stream fixture", async () => {
    const events = (await readEvents("agy", "agy-stream.jsonl")).filter((e) => e !== null);
    expect(events.map((e) => e.kind)).toEqual(["session", "tool", "text", "result"]);
    expect(events[0]!.sessionId).toBe("4c16ae87-1ffc-43a7-8e78-a4b78b749a6b");
    expect(events[1]!.text).toBe("run_command: echo probe-hi");
    expect(events[2]!.text).toBe("DONE");
    expect(events[3]!.text).toBe("DONE");
  });

  test("agy tool is reported on ACTIVE only", async () => {
    const all = await readEvents("agy", "agy-stream.jsonl");
    // l'état DONE du même outil ne produit rien
    expect(all[4]).toBeNull();
  });

  test("garbage line returns null", () => {
    expect(parseStreamLine("claude", "not json")).toBeNull();
    expect(parseStreamLine("agy", "{broken")).toBeNull();
    expect(parseStreamLine("claude", "")).toBeNull();
    expect(parseStreamLine("agy", "42")).toBeNull();
  });

  test("blank agy delta returns null", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "agent_response", text_delta: "\n" },
    });
    expect(parseStreamLine("agy", line)).toBeNull();
  });

  test("error results map to error", () => {
    const claude = parseStreamLine(
      "claude",
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom", session_id: "S" }),
    );
    expect(claude?.kind).toBe("error");
    expect(claude?.text).toContain("boom");

    const agy = parseStreamLine(
      "agy",
      JSON.stringify({ event: "result", result: { conversation_id: "C", status: "FAILED", response: "oops" } }),
    );
    expect(agy?.kind).toBe("error");
    expect(agy?.text).toContain("oops");
  });

  test("long tool summary is truncated to 120 characters", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "x".repeat(500) } }] },
    });
    const event = parseStreamLine("claude", line);
    expect(event?.kind).toBe("tool");
    expect(event!.text.length).toBeLessThanOrEqual(120);
  });
});
