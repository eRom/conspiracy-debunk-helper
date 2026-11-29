import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal } from "../src/journal.ts";

describe("journal", () => {
  test("appends one timestamped line per message to desk.log and echoes it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "journal-"));
    const echoed: string[] = [];
    let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
    const log = createJournal(join(dir, "logs"), { now: () => clock, echo: (line) => echoed.push(line) });
    log("draw text=T1");
    clock += 1500;
    log("launch slug=a agent=x text=T1");
    const text = await readFile(join(dir, "logs", "desk.log"), "utf8");
    expect(text).toBe("2026-11-29T12:00:00.000Z draw text=T1\n2026-11-29T12:00:01.500Z launch slug=a agent=x text=T1\n");
    expect(echoed).toEqual(text.trimEnd().split("\n"));
  });

  test("a second journal on the same directory appends, never truncates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "journal-"));
    const opts = { now: () => 0, echo: () => {} };
    createJournal(dir, opts)("one");
    createJournal(dir, opts)("two");
    expect((await readFile(join(dir, "desk.log"), "utf8")).trimEnd().split("\n")).toHaveLength(2);
  });

  test("an unwritable directory never throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "journal-"));
    await Bun.write(join(dir, "file"), "x");
    const echoed: string[] = [];
    const log = createJournal(join(dir, "file", "sub"), { now: () => 0, echo: (line) => echoed.push(line) });
    expect(() => log("still echoed")).not.toThrow();
    expect(echoed).toHaveLength(1);
  });
});
