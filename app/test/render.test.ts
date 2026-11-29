import { describe, expect, test } from "bun:test";
import type { AgentPreset } from "../src/agents.ts";
import type { DeskRow, DeskSnapshot } from "../src/orchestrator.ts";
import type { RunRecord, RunStatus } from "../src/runs.ts";
import { renderAlerts, renderDraw, renderFollow, renderHeader, renderPanel, renderRunning, type ViewState } from "../web/render.ts";

const AGENTS: AgentPreset[] = [
  { id: "claude-opus-medium", label: "Claude Opus 5.5 · medium", kind: "claude", model: "claude-opus-5-5", effort: "medium" },
  { id: "agy-neon-high", label: "agy · Gemini 4 Neon high", kind: "agy", model: "gemini-4-neon", effort: "high" },
];

const EVIL = '<img src=x onerror="alert(1)">';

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

function snapshot(extra: Partial<DeskSnapshot> = {}): DeskSnapshot {
  return {
    site: { total: 1400, deposes: 58, restants: 1323 },
    mine: { deposited: 6, published: 0 },
    draw: null,
    running: [],
    rows: [],
    queuePaused: false,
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

describe("en-tête", () => {
  test("nom en texte brut et compteurs", () => {
    const html = renderHeader(state());
    expect(html).toContain("Conspiracy Debunk");
    expect(html.replace(/\s/g, " ")).toContain("1 323 restants · 58 déposés");
    expect(html).toContain("toi : 6 déposés, 0 publié");
  });

  test("sans compteurs du site, ceux de Romain restent", () => {
    const html = renderHeader(state({ snapshot: snapshot({ site: null }) }));
    expect(html).not.toContain("restant");
    expect(html).toContain("toi : 6 déposés");
  });
});

describe("tirage", () => {
  test("rien de tiré : « Tirer un article » est la seule action primaire", () => {
    const html = renderDraw(state());
    expect(html).toContain("Tirer un article");
    expect(html).not.toContain("Lancer");
    expect(primaries(html)).toBe(1);
  });

  test("texte tiré : « Lancer » devient la primaire, « Un autre » et le choix d'agent sont là", () => {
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

  test("fin de tirage et erreur de tirage", () => {
    expect(renderDraw(state({ snapshot: snapshot({ draw: { finished: true } }) }))).toContain("Tous les textes ont reçu une vérification.");
    expect(renderDraw(state({ drawError: "site injoignable" }))).toContain("site injoignable");
  });

  test("un lien qui n'est pas http(s) n'est jamais rendu cliquable", () => {
    const html = renderDraw(state({ snapshot: snapshot({ draw: { ...drawn, url: "javascript:alert(1)" } }) }));
    expect(html).not.toContain("javascript:");
  });
});

describe("alertes", () => {
  test("file en pause : bouton « Reprendre les dépôts » ; message d'action échappé", () => {
    const html = renderAlerts(state({ snapshot: snapshot({ queuePaused: true }), notice: EVIL }));
    expect(html).toContain("Reprendre les dépôts");
    expect(html).not.toContain("<img");
    expect(renderAlerts(state())).toBe("");
  });

  test("connexion au serveur perdue : message visible", () => {
    expect(renderAlerts(state({ offline: true }))).toContain("Connexion au serveur perdue");
  });
});

describe("en cours", () => {
  test("rangée ouvrable, durée, agent et dernière étape lisible", () => {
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

  test("l'événement en direct prend le pas sur celui de l'instantané", () => {
    const snap = snapshot({ running: [{ run: run("running"), lastEvent: { kind: "text", text: "ancien" } }] });
    const html = renderRunning(state({ snapshot: snap, live: { demo: { kind: "text", text: "récent" } } }));
    expect(html).toContain("récent");
    expect(html).not.toContain("ancien");
  });

  test("titre d'un texte du site échappé ; aucun run : message", () => {
    const snap = snapshot({ running: [{ run: run("running", { title: EVIL }) }] });
    expect(renderRunning(state({ snapshot: snap }))).not.toContain("<img");
    expect(renderRunning(state())).toContain("Aucun article en cours.");
  });
});

describe("suivi", () => {
  test("audit KO : état, sortie de l'audit, Relancer ; les plus récentes d'abord", () => {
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

  test("ligne historique : agent « inconnu », « déposé » neutre, pas d'action de relance", () => {
    const snap = snapshot({ rows: [row({ depotStatus: "done", depotId: "d43c2a89" })] });
    const html = renderFollow(state({ snapshot: snap }));
    expect(html).toContain("inconnu");
    expect(html).toContain("déposé");
    expect(html).not.toContain("Relancer");
  });

  test("audit incomplet : « Déposer quand même » ; dépôt en erreur : « Relancer le dépôt »", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ run: run("audit_incomplete") }), row({ folder: "articles/b/", run: run("deposit_error", { slug: "b", folder: "articles/b/" }) })] }) }));
    expect(html).toContain("Déposer quand même");
    expect(html).toContain("Relancer le dépôt");
  });

  test("un run en cours s'arrête depuis « En cours » seulement, pas en double dans le suivi", () => {
    const html = renderFollow(state({ snapshot: snapshot({ rows: [row({ run: run("running") })] }) }));
    expect(html).toContain("en cours");
    expect(html).not.toContain("Arrêter");
  });

  test("titres et messages venus de l'extérieur sont échappés", () => {
    const snap = snapshot({ rows: [row({ title: EVIL, run: run("deposit_refused", { siteMessage: EVIL }) })] });
    expect(renderFollow(state({ snapshot: snap }))).not.toContain("<img");
  });
});

describe("panneau de suivi", () => {
  const panel = { slug: "demo", title: "Demo", mode: "progress" as const, events: [], verification: null, error: null };

  test("flux lisible : outil en mono, texte en prose, résultat et erreur colorés, jamais de JSON", () => {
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

  test("texte d'agent échappé ; panneau vide ; erreur de chargement", () => {
    expect(renderPanel(state({ panel: { ...panel, events: [{ kind: "text", text: EVIL }] } }))).not.toContain("<img");
    expect(renderPanel(state({ panel }))).toContain("Aucune étape pour l'instant.");
    expect(renderPanel(state({ panel: { ...panel, error: "aucune VERIFICATION.md pour demo" } }))).toContain("aucune VERIFICATION.md pour demo");
  });

  test("VERIFICATION.md en texte brut échappé, sans action primaire", () => {
    const html = renderPanel(state({ panel: { ...panel, mode: "verification", verification: "# Titre\n" + EVIL } }));
    expect(html).toContain('<pre class="doc">');
    expect(html).not.toContain("<img");
    expect(primaries(html)).toBe(0);
  });

  test("pas de panneau ouvert : rien", () => {
    expect(renderPanel(state())).toBe("");
  });
});
