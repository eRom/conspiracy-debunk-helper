import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseStreamLine, type ProgressEvent } from "../src/stream.ts";

// Un tableau par ligne de la fixture (vide quand la ligne n'apporte rien).
async function readEvents(kind: "claude" | "agy", name: string): Promise<ProgressEvent[][]> {
  const text = await Bun.file(join(import.meta.dir, "fixtures", name)).text();
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => parseStreamLine(kind, line));
}

describe("parseStreamLine", () => {
  test("claude stream fixture", async () => {
    const events = (await readEvents("claude", "claude-stream.jsonl")).flat();
    expect(events.map((e) => e.kind)).toEqual(["session", "tool", "text", "result"]);
    expect(events[0]!.sessionId).toBe("92431554-969c-499e-b15d-5c00c8d0822a");
    expect(events[1]!.text).toBe("Bash: echo probe-hi");
    expect(events[2]!.text).toBe("DONE");
    expect(events[3]!.text).toBe("DONE");
  });

  test("claude hook, rate limit and tool result lines give nothing", async () => {
    const all = await readEvents("claude", "claude-stream.jsonl");
    // ordre : init, tool_use, hook_started, rate_limit_event, tool_result, texte, résultat
    expect(all[2]).toEqual([]);
    expect(all[3]).toEqual([]);
    expect(all[4]).toEqual([]);
  });

  test("agy stream fixture", async () => {
    const events = (await readEvents("agy", "agy-stream.jsonl")).flat();
    expect(events.map((e) => e.kind)).toEqual(["session", "tool", "text", "result"]);
    expect(events[0]!.sessionId).toBe("4c16ae87-1ffc-43a7-8e78-a4b78b749a6b");
    expect(events[1]!.text).toBe("run_command: echo probe-hi");
    expect(events[2]!.text).toBe("DONE");
    expect(events[3]!.text).toBe("DONE");
  });

  test("agy tool is reported on ACTIVE only", async () => {
    const all = await readEvents("agy", "agy-stream.jsonl");
    // l'état DONE du même outil ne produit rien
    expect(all[4]).toEqual([]);
  });

  test("garbage line returns nothing", () => {
    expect(parseStreamLine("claude", "not json")).toEqual([]);
    expect(parseStreamLine("agy", "{broken")).toEqual([]);
    expect(parseStreamLine("claude", "")).toEqual([]);
    expect(parseStreamLine("agy", "42")).toEqual([]);
  });

  test("blank agy delta returns nothing", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "agent_response", text_delta: "\n" },
    });
    expect(parseStreamLine("agy", line)).toEqual([]);
  });

  test("error results map to error", () => {
    const claude = parseStreamLine(
      "claude",
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom", session_id: "S" }),
    );
    expect(claude).toHaveLength(1);
    expect(claude[0]!.kind).toBe("error");
    expect(claude[0]!.text).toContain("boom");

    const agy = parseStreamLine(
      "agy",
      JSON.stringify({ event: "result", result: { conversation_id: "C", status: "FAILED", response: "oops" } }),
    );
    expect(agy).toHaveLength(1);
    expect(agy[0]!.kind).toBe("error");
    expect(agy[0]!.text).toContain("oops");
  });

  test("claude non-success subtype is error", () => {
    const events = parseStreamLine(
      "claude",
      JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false, num_turns: 30, session_id: "S" }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("error");
    expect(events[0]!.text).toContain("error_max_turns");
  });

  test("multi-block claude message yields every block", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Je lance la commande." },
          { type: "tool_use", name: "Bash", input: { command: "ls articles" } },
          { type: "text", text: "   " },
        ],
      },
    });
    const events = parseStreamLine("claude", line);
    expect(events.map((e) => e.kind)).toEqual(["text", "tool"]);
    expect(events[0]!.text).toBe("Je lance la commande.");
    expect(events[1]!.text).toBe("Bash: ls articles");
  });

  test("long tool summary is truncated to 120 characters", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "x".repeat(500) } }] },
    });
    const events = parseStreamLine("claude", line);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("tool");
    expect(events[0]!.text.length).toBeLessThanOrEqual(120);
  });
});
