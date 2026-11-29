import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRuns, saveRun, setStatus, type RunRecord } from "../src/runs.ts";

function makeRun(slug: string): RunRecord {
  return {
    slug,
    folder: `articles/${slug}`,
    textId: "t1",
    jeton: "j1",
    drawnAt: 1,
    title: "Titre",
    url: "https://example.org/a",
    date: null,
    agentId: "claude-opus-medium",
    delaiMinS: 0,
    logPath: "/tmp/x.log",
    exitPath: "/tmp/x.exit",
    startedAt: 10,
    status: "running",
    auditAttempts: 0,
    depositAttempts: 0,
    history: [{ at: 10, status: "running" }],
  };
}

describe("runs", () => {
  test("saveRun then loadRuns round-trips", async () => {
    const dir = await mkdtemp(join(tmpdir(), "runs-"));
    const a = makeRun("alpha");
    const b = { ...makeRun("beta"), pid: 42, sessionId: "s" };
    await saveRun(dir, a);
    await saveRun(dir, b);
    await saveRun(dir, { ...a, title: "Modifié" });
    const loaded = (await loadRuns(dir)).sort((x, y) => x.slug.localeCompare(y.slug));
    expect(loaded).toEqual([{ ...a, title: "Modifié" }, b]);
    // aucun fichier temporaire ne subsiste après l'écriture atomique
    expect((await readdir(dir)).sort()).toEqual(["alpha.json", "beta.json"]);
  });

  test("loadRuns on a missing directory returns an empty list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "runs-"));
    expect(await loadRuns(join(dir, "absent"))).toEqual([]);
  });

  test("setStatus appends history", () => {
    const run = makeRun("alpha");
    const next = setStatus(run, "auditing", "agent terminé", 99);
    expect(next.status).toBe("auditing");
    expect(next.history).toEqual([
      { at: 10, status: "running" },
      { at: 99, status: "auditing", note: "agent terminé" },
    ]);
    expect(next.slug).toBe("alpha");
  });
});
