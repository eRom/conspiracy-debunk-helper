import { describe, expect, test } from "bun:test";
import type { DeskRow } from "../src/orchestrator.ts";
import type { AgentPreset } from "../src/agents.ts";
import type { RunRecord, RunStatus } from "../src/runs.ts";
import {
  STATUS_VIEW,
  agentName,
  countLabel,
  debunkPageUrl,
  detailText,
  formatDuration,
  mineCounters,
  readableEvents,
  rowActions,
  rowState,
  siteCounters,
  slugOfFolder,
} from "../web/format.ts";

const AGENTS: AgentPreset[] = [
  { id: "claude-opus-medium", label: "Claude Opus 5.5 · medium", kind: "claude", model: "claude-opus-5-5", effort: "medium" },
  { id: "agy-neon-high", label: "agy · Gemini 4 Neon high", kind: "agy", model: "gemini-4-neon", effort: "high" },
];

function run(status: RunStatus, extra: Partial<RunRecord> = {}): RunRecord {
  return {
    slug: "demo",
    folder: "articles/demo/",
    textId: "T1",
    jeton: "j",
    drawnAt: 0,
    title: "Demo",
    url: "https://example.org/a",
    date: null,
    agentId: "agy-neon-high",
    delaiMinS: 0,
    logPath: "/l",
    exitPath: "/e",
    startedAt: 0,
    status,
    auditAttempts: 0,
    depositAttempts: 0,
    history: [{ at: 0, status }],
    ...extra,
  };
}

function row(extra: Partial<DeskRow> = {}): DeskRow {
  return {
    title: "Demo",
    folder: "articles/demo/",
    date: "29-11-2026",
    depotId: "NA",
    depotStatus: "todo",
    agentLabel: "inconnu",
    published: false,
    ...extra,
  };
}

describe("counters", () => {
  test("uses the singular for 0 and 1 and the plural from 2", () => {
    expect(countLabel(0, "déposé", "déposés")).toBe("0 déposé");
    expect(countLabel(1, "déposé", "déposés")).toBe("1 déposé");
    expect(countLabel(2, "déposé", "déposés")).toBe("2 déposés");
  });

  test("formats the site counters and the user counters with a readable thousands separator", () => {
    expect(siteCounters({ total: 1400, deposes: 58, restants: 1323 })?.replace(/\s/g, " ")).toBe("1 323 restants · 58 déposés");
    expect(siteCounters({ total: 3, deposes: 1, restants: 0 })).toBe("0 restant · 1 déposé");
    expect(siteCounters(null)).toBeNull();
    expect(mineCounters({ deposited: 6, published: 0 })).toBe("toi : 6 déposés, 0 publié");
    expect(mineCounters({ deposited: 1, published: 1 })).toBe("toi : 1 déposé, 1 publié");
  });
});

describe("states", () => {
  test("labels and colours follow the spec", () => {
    const expected: Record<RunStatus, [string, string]> = {
      running: ["en cours", "green"],
      auditing: ["audit…", "green"],
      deposit_queued: ["dépôt en file", "yellow"],
      depositing: ["dépôt…", "yellow"],
      awaiting_human: ["attend ta main", "yellow"],
      audit_incomplete: ["audit incomplet", "yellow"],
      needs_check: ["à vérifier", "yellow"],
      deposit_unclear: ["dépôt à clarifier", "yellow"],
      under_review: ["en relecture", "yellow"],
      agent_failed: ["agent en échec", "red"],
      audit_failed: ["audit KO", "red"],
      deposit_refused: ["dépôt refusé", "red"],
      deposit_error: ["dépôt en erreur", "red"],
      conflict: ["grillé", "red"],
      deposited: ["déposé", "neutral"],
      published: ["publié", "green"],
    };
    for (const [status, [label, tone]] of Object.entries(expected)) {
      expect(STATUS_VIEW[status as RunStatus]).toEqual({ label, tone: tone as "green" });
    }
    expect(Object.keys(STATUS_VIEW).sort()).toEqual(Object.keys(expected).sort());
  });

  test("a row with a run shows the run state, a published row shows published", () => {
    expect(rowState(row({ run: run("audit_failed") }))).toEqual({ label: "audit KO", tone: "red" });
    expect(rowState(row({ run: run("deposited"), published: true }))).toEqual({ label: "publié", tone: "green" });
  });

  test("a row without a run: deposited with a number, to launch, in progress outside the app", () => {
    expect(rowState(row({ depotStatus: "done", depotId: "d43c2a89" })).label).toBe("déposé");
    expect(rowState(row({ depotStatus: "todo" })).label).toBe("à lancer");
    expect(rowState(row({ depotStatus: "in-progress" })).label).toBe("en cours hors app");
    expect(rowState(row({ depotStatus: "done", depotId: "d43c2a89", published: true })).label).toBe("publié");
  });

  test("a done row without a deposit number shows French copy, never the raw status", () => {
    expect(rowState(row({ depotStatus: "done", depotId: "NA" }))).toEqual({ label: "terminé, non déposé", tone: "yellow" });
    expect(rowActions(row({ depotStatus: "done", depotId: "NA" }))).toEqual(["verification"]);
  });});

describe("row actions", () => {
  test("offers the right actions per state and none on a terminal state", () => {
    expect(rowActions(row({ run: run("running") }))).toEqual(["stop"]);
    expect(rowActions(row({ run: run("agent_failed") }))).toEqual(["relaunch", "abandon"]);
    expect(rowActions(row({ run: run("audit_failed") }))).toEqual(["relaunch", "abandon", "verification"]);
    expect(rowActions(row({ run: run("audit_incomplete") }))).toEqual(["relaunch", "deposit-anyway", "abandon", "verification"]);
    expect(rowActions(row({ run: run("deposit_error") }))).toEqual(["retry-deposit", "abandon", "verification"]);
    expect(rowActions(row({ run: run("awaiting_human") }))).toEqual(["retry-deposit", "verification"]);
    expect(rowActions(row({ run: run("conflict") }))).toEqual(["abandon", "verification"]);
    expect(rowActions(row({ depotStatus: "done", depotId: "d43c2a89" }))).toEqual(["verification"]);
    expect(rowActions(row({ depotStatus: "todo" }))).toEqual([]);
  });

  test("abandon is offered when nothing can have reached the site, and never on a row without a run", () => {
    const abandonable: RunStatus[] = ["agent_failed", "audit_failed", "audit_incomplete", "deposit_error", "deposit_refused", "conflict"];
    for (const status of Object.keys(STATUS_VIEW) as RunStatus[]) {
      expect(rowActions(row({ run: run(status) })).includes("abandon")).toBe(abandonable.includes(status));
    }
    expect(rowActions(row({ depotStatus: "todo" }))).not.toContain("abandon");
    expect(rowActions(row({ depotStatus: "done", depotId: "NA" }))).not.toContain("abandon");
  });

  test("the depot number is typed by hand on the two ambiguous deposit states only", () => {
    for (const status of Object.keys(STATUS_VIEW) as RunStatus[]) {
      const offered = rowActions(row({ run: run(status) })).includes("depot-id");
      expect(offered).toBe(status === "needs_check" || status === "deposit_unclear");
    }
    expect(rowActions(row({ run: run("needs_check") }))).toEqual(["depot-id", "verification"]);
    expect(rowActions(row({ run: run("deposit_unclear") }))).toEqual(["retry-deposit", "depot-id", "verification"]);
    expect(rowActions(row({ depotStatus: "done", depotId: "d43c2a89" }))).not.toContain("depot-id");
  });

  test("a deposit under human review offers neither a number to type, a resend nor an abandon", () => {
    expect(rowActions(row({ run: run("under_review") }))).toEqual(["verification"]);
    expect(detailText(run("under_review", { siteMessage: "relecture humaine avant traitement" }))).toBe("relecture humaine avant traitement");
  });

  test("a folder outside articles/<slug>/ has no VERIFICATION.md to open", () => {
    expect(slugOfFolder("articles/demo/")).toBe("demo");
    expect(slugOfFolder("autre/demo/")).toBeNull();
    expect(rowActions(row({ folder: "autre/demo/", depotStatus: "done", depotId: "d43c2a89" }))).toEqual([]);
  });
});

describe("agent", () => {
  test("short agent name from a preset id or from the label of a row without a run", () => {
    expect(agentName(AGENTS, "claude-opus-medium")).toBe("Opus");
    expect(agentName(AGENTS, "agy-neon-high")).toBe("agy");
    expect(agentName(AGENTS, "inconnu-total")).toBe("inconnu-total");
  });
});

describe("duration", () => {
  test("seconds, minutes, hours", () => {
    expect(formatDuration(4_000)).toBe("4 s");
    expect(formatDuration(12 * 60_000 + 5_000)).toBe("12 min");
    expect(formatDuration(65 * 60_000)).toBe("1 h 05");
    expect(formatDuration(-5)).toBe("0 s");
  });
});

describe("failure detail", () => {
  test("audit failure shows the audit errors, not the run JSON", () => {
    const r = run("audit_failed", {
      lastAudit: { exitCode: 1, output: "x", errors: ["tiret cadratin ligne 4", "citation absente"], warnings: [], quoteCheckSkipped: false },
    });
    expect(detailText(r)).toBe("tiret cadratin ligne 4\ncitation absente");
  });

  test("agent failure shows the last state note, capped at 6 lines", () => {
    const note = Array.from({ length: 10 }, (_, i) => "ligne " + i).join("\n");
    const r = run("agent_failed", { history: [{ at: 0, status: "running" }, { at: 1, status: "agent_failed", note }] });
    expect(detailText(r)?.split("\n")).toHaveLength(6);
  });

  test("refused deposit shows the site message, a healthy state shows nothing", () => {
    expect(detailText(run("deposit_refused", { siteMessage: "Trop de dépôts" }))).toBe("Trop de dépôts");
    expect(detailText(run("running"))).toBeNull();
    expect(detailText(undefined)).toBeNull();
  });
});

describe("agent feed", () => {
  test("session events are not shown", () => {
    const shown = readableEvents([
      { kind: "session", text: "session", sessionId: "s" },
      { kind: "tool", text: "Bash: echo hi" },
      { kind: "text", text: "Je lis la page." },
    ]);
    expect(shown.map((e) => e.kind)).toEqual(["tool", "text"]);
  });
});

describe("Conspiracy Debunk page", () => {
  test("an article maps to the site page built the way participer.js builds it", () => {
    expect(debunkPageUrl("https://www.conspiracywatch.info/conspire-theme-de-l-edition-2008-du-festival-transmediale-de-berlin_a98.html")).toBe(
      "https://conspiracydebunk.info/articles/conspire-theme-de-l-edition-2008-du-festival-transmediale-de-berlin_a98/",
    );
    expect(debunkPageUrl("https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html")).toBe(
      "https://conspiracydebunk.info/articles/la-pensee-a-lere-du-ragot-planetaire/",
    );
  });

  test("a notice maps to its fiche, and an address outside Conspiracy Watch maps to nothing", () => {
    expect(debunkPageUrl("https://www.conspiracywatch.info/notice/juan-branco")).toBe("https://conspiracydebunk.info/fiches/notice-juan-branco/");
    expect(debunkPageUrl("https://example.org/x.html")).toBeNull();
  });
});
