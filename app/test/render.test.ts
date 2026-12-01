import { describe, expect, test } from "bun:test";
import type { AgentPreset } from "../src/agents.ts";
import type { DeskRow, DeskSnapshot } from "../src/orchestrator.ts";
import type { RunRecord, RunStatus } from "../src/runs.ts";
import { applySnapshot, renderAlerts, renderDraw, renderFollow, renderHeader, renderPanel, renderRunning, type ViewState } from "../web/render.ts";

const AGENTS: AgentPreset[] = [
  { id: "claude-opus-medium", label: "Claude Opus 5.5 · medium", kind: "claude", model: "claude-opus-5-5", effort: "medium" },
  { id: "agy-neon-high", label: "agy · Gemini 4 Neon high", kind: "agy", model: "gemini-4-neon", effort: "high" },
];

const EVIL = '<img src=x onerror="alert(1)">';
// Charges qui sortiraient d'un attribut entre guillemets doubles ou simples.
const BREAKOUT_DOUBLE = 'x" onfocus="y';
const BREAKOUT_SINGLE = "x' onfocus='y";

/** Les guillemets sont neutralisés : jamais de séquence onfocus=" ou onfocus=' dans la sortie. */
function expectNoAttributeBreakout(html: string) {
  expect(html).not.toContain('onfocus="');
  expect(html).not.toContain("onfocus='");
  expect(html).toContain("onfocus=&quot;y");
  expect(html).toContain("onfocus=&#39;y");
}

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
  return { title: "Demo", folder: "articles/demo/", date: "29-11-2026", depotId: "NA", depotStatus: "todo", agentLabel: "inconnu", published: false, ...extra };
}

describe("daily quota", () => {
  test("a full quota disables the draw button and says when it comes back", () => {
    const html = renderDraw(state({ snapshot: snapshot({ quota: { used: 50, limit: 50 } }) }));
    expect(html).toMatch(/data-action="draw"[^>]*disabled/);
    expect(html).toContain("Quota du jour atteint (50/50 dépôts) : reprise demain.");
  });

  test("the header shows the day's count", () => {
    expect(renderHeader(state({ snapshot: snapshot({ quota: { used: 47, limit: 50 } }) }))).toMatch(/aujourd(?:'|&#39;|&#x27;)hui : 47\/50/);
  });
});

function snapshot(extra: Partial<DeskSnapshot> = {}): DeskSnapshot {
  return {
    site: { total: 1400, deposes: 58, restants: 1323 },
    mine: { deposited: 6, published: 0 },
    draw: null,
    running: [],
    rows: [],
    queuePaused: false,
    quota: { used: 0, limit: 50 },
    agents: AGENTS,
    ...extra,
  };
}

function state(extra: Partial<ViewState> = {}): ViewState {
  return {
    snapshot: snapshot(),
    agentId: "claude-opus-medium",
    drawing: false,
    launching: false,
    drawError: null,
    notice: null,
    offline: false,
    live: {},
    now: 12 * 60_000,
    panel: null,
    ...extra,
  };
}

const drawn = { id: "A1", genre: "Article", titre: "Le rap d'Akhenaton", url: "https://www.conspiracywatch.info/x", date: "2015-03-25", rubrique: "En bref / Politique", mots: 178, jeton: "j", delaiMinS: 120, drawnAt: 0 };

/** Tout élément portant data-action doit être un vrai <button> : focusable et activable au clavier. */
function expectOnlyButtonsAreActionable(html: string) {
  const carriers = html.match(/<[a-z0-9]+[^>]*data-action/g) ?? [];
  for (const tag of carriers) expect(tag.startsWith("<button ")).toBe(true);
}

const primaries = (html: string) => (html.match(/class="btn btn-primary/g) ?? []).length;

describe("header", () => {
  test("plain-text product name and counters", () => {
    const html = renderHeader(state());
    expect(html).toContain("Conspiracy Debunk");
    expect(html.replace(/\s/g, " ")).toContain("1 323 restants · 58 déposés");
    expect(html).toContain("toi : 6 déposés, 0 publié");
  });

  test("without site counters, the user counters remain", () => {
    const html = renderHeader(state({ snapshot: snapshot({ site: null }) }));
    expect(html).not.toContain("restant");
    expect(html).toContain("toi : 6 déposés");
  });
});

describe("draw", () => {
  test("nothing drawn: the draw button is the only primary action", () => {
    const html = renderDraw(state());
    expect(html).toContain("Tirer un article");
    expect(html).not.toContain("Lancer");
    expect(primaries(html)).toBe(1);
  });

  test("text drawn: launch becomes the primary action, with the other-text button and the agent choice", () => {
    const html = renderDraw(state({ snapshot: snapshot({ draw: drawn }) }));
    expect(html).toContain("Un autre");
    expect(html).not.toContain("Tirer un article");
    expect(html).toContain("Opus medium");
    expect(html).toContain("agy Neon high");
    expect(html).toContain("2015-03-25 · En bref · 178 mots");
    expect(html).toContain('href="https://www.conspiracywatch.info/x"');
    expect(primaries(html)).toBe(1);
    expect(html).toMatch(/btn-primary[^>]*data-action="launch"[^>]*data-text="A1"/);
    expect(html).toMatch(/aria-pressed="true"[^>]*data-agent="claude-opus-medium"|data-agent="claude-opus-medium"[^>]*aria-pressed="true"/);
    expectOnlyButtonsAreActionable(html);
  });

  test("end of draw and draw error", () => {
    expect(renderDraw(state({ snapshot: snapshot({ draw: { finished: true } }) }))).toContain("Tous les textes ont reçu une vérification.");
    expect(renderDraw(state({ drawError: "site injoignable" }))).toContain("site injoignable");
  });

  test("a drawn title or URL cannot break out of an attribute", () => {
    const double = renderDraw(state({ snapshot: snapshot({ draw: { ...drawn, titre: BREAKOUT_DOUBLE, url: "https://x.org/" + BREAKOUT_DOUBLE } }) }));
    const single = renderDraw(state({ snapshot: snapshot({ draw: { ...drawn, titre: BREAKOUT_SINGLE, url: "https://x.org/" + BREAKOUT_SINGLE } }) }));
    expectNoAttributeBreakout(double + single);
  });

  test("a link that is not http(s) is never rendered clickable", () => {
    const html = renderDraw(state({ snapshot: snapshot({ draw: { ...drawn, url: "javascript:alert(1)" } }) }));
    expect(html).not.toContain("javascript:");
  });
});

describe("alerts", () => {
  test("paused queue shows the resume button, the action notice is escaped", () => {
    const html = renderAlerts(state({ snapshot: snapshot({ queuePaused: true }), notice: EVIL }));
    expect(html).toContain("Reprendre les dépôts");
    expect(html).not.toContain("<img");
    expect(renderAlerts(state())).toBe("");
  });

  test("lost server connection shows a visible message", () => {
    expect(renderAlerts(state({ offline: true }))).toContain("Connexion au serveur perdue");
  });
});

describe("running", () => {
  test("openable row with duration, agent and readable last step", () => {
    const snap = snapshot({ running: [{ run: run("running"), lastEvent: { kind: "tool", text: "Bash: echo hi" } }] });
    const html = renderRunning(state({ snapshot: snap }));
    expect(html).toContain("En cours");
    expect(html).toContain("12 min");
    expect(html).toContain(">agy<");
    expect(html).toContain("Bash: echo hi");
    expect(html).toContain("Arrêter");
    expect(html).toContain('data-action="open-panel"');
    expectOnlyButtonsAreActionable(html);
  });

  test("a run title cannot break out of an attribute", () => {
    const html = [BREAKOUT_DOUBLE, BREAKOUT_SINGLE]
      .map((title) => renderRunning(state({ snapshot: snapshot({ running: [{ run: run("running", { title, slug: "demo" }) }] }) })))
      .join("");
    expectNoAttributeBreakout(html);
  });

  test("the live event takes precedence over the snapshot one", () => {
    const snap = snapshot({ running: [{ run: run("running"), lastEvent: { kind: "text", text: "ancien" } }] });
    const html = renderRunning(state({ snapshot: snap, live: { demo: { kind: "text", text: "récent" } } }));
    expect(html).toContain("récent");
    expect(html).not.toContain("ancien");
  });

  test("site title is escaped, no run shows a message", () => {
    const snap = snapshot({ running: [{ run: run("running", { title: EVIL }) }] });
    expect(renderRunning(state({ snapshot: snap }))).not.toContain("<img");
    expect(renderRunning(state())).toContain("Aucun article en cours.");
  });
});

describe("follow-up list", () => {
  test("audit failure shows state, audit output and relaunch, newest rows first", () => {
    const failed = run("audit_failed", {
      lastAudit: { exitCode: 1, output: "x", errors: ["tiret cadratin ligne 4"], warnings: [], quoteCheckSkipped: false },
    });
    const snap = snapshot({
      rows: [
        row({ title: "Ancienne", folder: "articles/old/", depotStatus: "done", depotId: "d43c2a89" }),
        row({ title: "Récente", run: failed }),
      ],
    });
    const html = renderFollow(state({ snapshot: snap }));
    expect(html).toContain("audit KO");
    expect(html).toContain("tiret cadratin ligne 4");
    expect(html).toContain("Relancer");
    expect(html).toContain("Voir VERIFICATION.md");
    expect(html).toContain("d43c2a89");
    expect(html.indexOf("Récente")).toBeLessThan(html.indexOf("Ancienne"));
    expectOnlyButtonsAreActionable(html);
  });

  test("historical row: unknown agent, neutral deposited state, no relaunch action", () => {
    const snap = snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89" })] });
    const html = renderFollow(state({ snapshot: snap }));
    expect(html).toContain("inconnu");
    expect(html).toContain("déposé");
    expect(html).not.toContain("Relancer");
  });

  test("a historical row with a declared agent shows it like a run, without the unknown style", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89", agentLabel: "agy" })] }) }));
    expect(html).toContain('<span class="cell-agent">agy</span>');
    const unknown = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89" })] }) }));
    expect(unknown).toContain('<span class="cell-agent is-unknown">inconnu</span>');
  });

  test("a historical row shows the Conspiracy Watch link from its row url, and only for web urls", () => {
    const link = 'aria-label="Ouvrir sur Conspiracy Watch"';
    const withUrl = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89", url: "https://www.conspiracywatch.info/x.html" })] }) }));
    expect(withUrl).toContain(link);
    expect(withUrl).toContain('href="https://www.conspiracywatch.info/x.html"');
    const without = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89" })] }) }));
    expect(without).not.toContain(link);
    const unsafe = renderFollow(state({ snapshot: snapshot({ rows: [row({ url: "javascript:alert(1)" })] }) }));
    expect(unsafe).not.toContain(link);
  });

  test("every row links to Conspiracy Watch, and to Conspiracy Debunk only once published", () => {
    const cw = "https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html";
    const watch = 'href="' + cw + '"';
    const page = 'href="https://conspiracydebunk.info/articles/la-pensee-a-lere-du-ragot-planetaire/"';
    const published = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89", url: cw, published: true })] }) }));
    expect(published).toContain(watch);
    expect(published).toContain(page);
    expect(published).toContain('aria-label="Voir la vérification publiée sur Conspiracy Debunk"');
    const withoutNumber = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", run: run("published", { url: cw }) })] }) }));
    expect(withoutNumber).toContain(page);
    const deposited = renderFollow(state({ snapshot: snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89", run: run("deposited", { url: cw }) })] }) }));
    expect(deposited).toContain(watch);
    expect(deposited).not.toContain(page);
    expect(deposited).toContain('title="Pas encore publié sur Conspiracy Debunk"');
  });

  test("incomplete audit offers deposit anyway, deposit error offers deposit retry", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ run: run("audit_incomplete") }), row({ folder: "articles/b/", run: run("deposit_error", { slug: "b", folder: "articles/b/" }) })] }) }));
    expect(html).toContain("Déposer quand même");
    expect(html).toContain("Relancer le dépôt");
  });

  test("a failed run offers « Abandonner » as a row pill after « Relancer », carrying its slug and title", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ title: "Un texte sous paywall", run: run("agent_failed") })] }) }));
    expect(html).toContain('data-action="abandon"');
    expect(html).toContain('data-slug="demo"');
    expect(html).toContain('data-title="Un texte sous paywall"');
    expect(html.indexOf("Relancer")).toBeGreaterThan(-1);
    expect(html.indexOf("Abandonner")).toBeGreaterThan(html.indexOf("Relancer"));
    expectOnlyButtonsAreActionable(html);
    const published = renderFollow(state({ snapshot: snapshot({ rows: [row({ run: run("published") })] }) }));
    expect(published).not.toContain("Abandonner");
  });

  test("a running run is stopped from the running block only, not duplicated in the follow-up list", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ run: run("running") })] }) }));
    expect(html).toContain("en cours");
    expect(html).not.toContain("Arrêter");
  });

  test("a follow-up row cannot break out of an attribute through its title or URL", () => {
    const html = [BREAKOUT_DOUBLE, BREAKOUT_SINGLE]
      .map((title) =>
        renderFollow(state({ snapshot: snapshot({ rows: [row({ title, depotStatus: "done", depotId: "d43c2a89", run: run("deposited", { url: "https://x.org/" + title }) })] }) })),
      )
      .join("");
    expectNoAttributeBreakout(html);
  });

  test("titles and messages coming from outside are escaped", () => {
    const snap = snapshot({ rows: [row({ title: EVIL, run: run("deposit_refused", { siteMessage: EVIL }) })] });
    expect(renderFollow(state({ snapshot: snap }))).not.toContain("<img");
  });
});

describe("snapshot handling", () => {
  test("a snapshot is authoritative: stale live events are dropped, even for a run still running", () => {
    const s = state({ live: { demo: { kind: "text", text: "stale" }, gone: { kind: "text", text: "old" } } });
    applySnapshot(s, snapshot({ running: [{ run: run("running"), lastEvent: { kind: "text", text: "newer" } }] }));
    expect(s.live).toEqual({});
    expect(renderRunning(s)).toContain("newer");
    expect(renderRunning(s)).not.toContain("stale");
  });

  test("the follow-up panel closes when its row is gone, and stays when the row is still there", () => {
    const panel = { slug: "demo", title: "Demo", mode: "progress" as const, events: [], verification: null, error: null };
    const gone = state({ panel });
    applySnapshot(gone, snapshot({ rows: [row({ folder: "articles/other/" })] }));
    expect(gone.panel).toBeNull();
    const kept = state({ panel });
    applySnapshot(kept, snapshot({ rows: [row({ run: run("agent_failed") })] }));
    expect(kept.panel).toEqual(panel);
  });

  test("the selected agent falls back to the first preset when it no longer exists", () => {
    const s = state({ agentId: "removed-agent" });
    applySnapshot(s, snapshot());
    expect(s.agentId).toBe("claude-opus-medium");
    const kept = state({ agentId: "agy-neon-high" });
    applySnapshot(kept, snapshot());
    expect(kept.agentId).toBe("agy-neon-high");
  });
});

describe("follow-up panel", () => {
  const panel = { slug: "demo", title: "Demo", mode: "progress" as const, events: [], verification: null, error: null };

  test("readable feed: tool in mono, text as prose, coloured result and error, never JSON", () => {
    const html = renderPanel(
      state({
        panel: {
          ...panel,
          events: [
            { kind: "session", text: "session", sessionId: "s" },
            { kind: "tool", text: "Bash: echo hi" },
            { kind: "text", text: "Je lis la page." },
            { kind: "result", text: "Terminé." },
            { kind: "error", text: "boum" },
          ],
        },
      }),
    );
    expect(html).toContain("<code>Bash: echo hi</code>");
    expect(html).toContain("feed-text");
    expect(html).toContain("feed-result");
    expect(html).toContain("feed-error");
    expect(html).not.toContain("sessionId");
    expect(html).not.toContain("{");
    expectOnlyButtonsAreActionable(html);
  });

  test("agent text is escaped, empty panel, loading error", () => {
    expect(renderPanel(state({ panel: { ...panel, events: [{ kind: "text", text: EVIL }] } }))).not.toContain("<img");
    expect(renderPanel(state({ panel }))).toContain("Aucune étape pour l'instant.");
    expect(renderPanel(state({ panel: { ...panel, error: "aucune VERIFICATION.md pour demo" } }))).toContain("aucune VERIFICATION.md pour demo");
  });

  test("VERIFICATION.md as escaped plain text, without a primary action", () => {
    const html = renderPanel(state({ panel: { ...panel, mode: "verification", verification: "# Titre\n" + EVIL } }));
    expect(html).toContain('<pre class="doc">');
    expect(html).not.toContain("<img");
    expect(primaries(html)).toBe(0);
  });

  test("no open panel renders nothing", () => {
    expect(renderPanel(state())).toBe("");
  });
});
