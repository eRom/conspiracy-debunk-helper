import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_PRESETS, CONFIG } from "../src/config.ts";
import {
  buildAgentCommand,
  buildPrompt,
  isAlive,
  launchDetached,
  readExitCode,
  stopRun,
} from "../src/agents.ts";

// Attend une condition, au plus 5 s, sans sleep nu.
async function waitFor(condition: () => boolean, maxMs = 5000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await Bun.sleep(25);
  }
  return condition();
}

const claudePreset = AGENT_PRESETS["claude-opus-medium"]!;
const agyPreset = AGENT_PRESETS["agy-neon-high"]!;

describe("buildPrompt", () => {
  test("prompt without audit", () => {
    expect(buildPrompt("mon-slug")).toBe(
      "Utilise la skill conspiracy-debunk pour vérifier le dossier articles/mon-slug/.",
    );
  });

  test("prompt resuming existing deliverables carries the confirmation, without audit output", () => {
    expect(buildPrompt("mon-slug", undefined, true)).toBe(
      "Utilise la skill conspiracy-debunk pour vérifier le dossier articles/mon-slug/." +
        " NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger.",
    );
  });

  test("prompt with audit output", () => {
    expect(buildPrompt("mon-slug", "KO: citation absente")).toBe(
      "Utilise la skill conspiracy-debunk pour vérifier le dossier articles/mon-slug/." +
        " NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger." +
        " Le dernier audit a échoué avec : KO: citation absente",
    );
  });
});

describe("presets", () => {
  test("labels and ids", () => {
    expect(claudePreset.label).toBe("Claude Opus 5.5 · medium");
    expect(agyPreset.label).toBe("agy · Gemini 4 Neon high");
    for (const [id, preset] of Object.entries(AGENT_PRESETS)) expect(preset.id).toBe(id);
  });
});

describe("buildAgentCommand", () => {
  test("claude command matches preset", () => {
    expect(buildAgentCommand(claudePreset, "P")).toEqual([
      CONFIG.bins.claude,
      "-p", "P",
      "--model", "claude-opus-5-5",
      "--effort", "medium",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
    ]);
  });

  test("agy prompt is last after -p", () => {
    const cmd = buildAgentCommand(agyPreset, "P");
    expect(cmd).toEqual([
      CONFIG.bins.agy,
      "--model", "gemini-4-neon",
      "--effort", "high",
      "--dangerously-skip-permissions",
      "--output-format", "stream-json",
      "-p", "P",
    ]);
    expect(cmd[cmd.length - 2]).toBe("-p");
    expect(cmd[cmd.length - 1]).toBe("P");
  });

  test("resume id is passed", () => {
    const claude = buildAgentCommand(claudePreset, "P", "S1");
    expect(claude[claude.indexOf("--resume") + 1]).toBe("S1");
    expect(claude.slice(0, 3)).toEqual([CONFIG.bins.claude, "-p", "P"]);

    const agy = buildAgentCommand(agyPreset, "P", "C1");
    const at = agy.indexOf("--conversation");
    expect(agy[at + 1]).toBe("C1");
    expect(at).toBeLessThan(agy.indexOf("-p"));
    expect(agy[agy.length - 1]).toBe("P");
  });
});

describe("launchDetached", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "desk-agents-"));
  });
  afterEach(() => {
    delete process.env.CLAUDECODE;
  });

  test("launchDetached captures output and exit code", async () => {
    const logPath = join(dir, "run.log");
    const exitPath = join(dir, "run.exit");
    const pid = launchDetached(["/bin/sh", "-c", "echo hello; exit 3"], logPath, exitPath, dir);
    expect(pid).toBeGreaterThan(0);
    const done = await waitFor(() => existsSync(exitPath) && readFileSync(exitPath, "utf8").trim() !== "");
    expect(done).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("hello");
    expect(await readExitCode(exitPath)).toBe(3);
  });

  test("stopRun kills the process group", async () => {
    const pid = launchDetached(
      ["/bin/sh", "-c", "sleep 30"],
      join(dir, "s.log"),
      join(dir, "s.exit"),
      dir,
    );
    expect(isAlive(pid)).toBe(true);
    stopRun(pid);
    expect(await waitFor(() => !isAlive(pid), 2000)).toBe(true);
  });

  test("launchDetached rejects a missing cwd without an uncaught error", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      expect(() =>
        launchDetached(["/bin/sh", "-c", "echo hi"], join(dir, "m.log"), join(dir, "m.exit"), "/nonexistent-dir-desk"),
      ).toThrow("no pid");
      // laisse l'événement 'error' asynchrone du child se produire
      await Bun.sleep(300);
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  test("agent env drops session variables", async () => {
    process.env.CLAUDECODE = "1";
    const logPath = join(dir, "e.log");
    const exitPath = join(dir, "e.exit");
    launchDetached(["/bin/sh", "-c", "echo ${CLAUDECODE:-absent}"], logPath, exitPath, dir);
    await waitFor(() => existsSync(exitPath) && readFileSync(exitPath, "utf8").trim() !== "");
    expect(readFileSync(logPath, "utf8")).toContain("absent");
  });
});

describe("process helpers", () => {
  test("empty exit file reads null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-agents-"));
    const exitPath = join(dir, "x.exit");
    expect(await readExitCode(exitPath)).toBeNull();
    writeFileSync(exitPath, "");
    expect(await readExitCode(exitPath)).toBeNull();
    writeFileSync(exitPath, "0\n");
    expect(await readExitCode(exitPath)).toBe(0);
  });

  test("stopRun ignores missing pid", () => {
    expect(() => stopRun(undefined)).not.toThrow();
    expect(() => stopRun(0)).not.toThrow();
    expect(() => stopRun(-5)).not.toThrow();
    expect(isAlive(undefined)).toBe(false);
    expect(isAlive(0)).toBe(false);
  });
});
