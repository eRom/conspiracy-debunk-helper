import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildAgentCommand, buildPrompt } from "../src/agents.ts";
import { parseAuditOutput, type AuditResult } from "../src/audit.ts";
import { AGENT_PRESETS, CONFIG } from "../src/config.ts";
import type { DepositOutcome } from "../src/deposit.ts";
import { InvalidInputError, InvalidStateError, LaunchError, Orchestrator, UnknownRunError, type DeskEvent, type DeskRow } from "../src/orchestrator.ts";
import type { RunStatus } from "../src/runs.ts";
import { STATUS_VIEW, rowActions } from "../web/format.ts";
import { appendDepotRow, parseDepot } from "../src/depot.ts";
import { loadRuns, saveRun, type RunRecord } from "../src/runs.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const AGENT = "claude-opus-medium";
const MINUTE = 60_000;

const green: AuditResult = { exitCode: 0, output: "OK", errors: [], warnings: [], quoteCheckSkipped: false };
// Page de l'article illisible pendant l'audit : passager, l'audit est rejoué.
const incomplete: AuditResult = {
  exitCode: 0,
  output: "[AVERTISSEMENT] Impossible de recuperer https://x (timeout) ; verification verbatim ignoree.",
  errors: [],
  warnings: ["Impossible de recuperer https://x (timeout) ; verification verbatim ignoree."],
  quoteCheckSkipped: true,
  quoteCheckRetryable: true,
};
// Item sans citation (un lien mort, par exemple) : le même avertissement reviendrait à chaque rejeu.
const noQuote: AuditResult = {
  exitCode: 0,
  output: "[AVERTISSEMENT] Item 6 : aucun extrait entre « ... » sur la premiere ligne.",
  errors: [],
  warnings: ["Item 6 : aucun extrait entre « ... » sur la premiere ligne."],
  quoteCheckSkipped: true,
  quoteCheckRetryable: false,
};
// Page de l'article en 404 : définitif, produit par le vrai analyseur de sortie pour tester ensemble la règle et l'orchestrateur.
const pageGone: AuditResult = parseAuditOutput(
  0,
  "[AVERTISSEMENT] Impossible de recuperer https://www.conspiracywatch.info/x.html (HTTP Error 404: Not Found) ; verification verbatim ignoree.\nOK : conformite validee.\n",
);
const failed: AuditResult = { exitCode: 1, output: "[ERREUR] tiret cadratin", errors: ["tiret cadratin"], warnings: [], quoteCheckSkipped: false };

function drawResponse(id: string, title: string) {
  return {
    texte: { id, genre: "Article", titre: title, url: "https://www.conspiracywatch.info/" + id + ".html", date: "2015-03-25", rubrique: "En bref", mots: 178 },
    jeton: id + ".1795958094.fake-signature-for-tests",
    delai_min_s: 120,
  };
}

type Launched = { cmd: string[]; logPath: string; exitPath: string; cwd: string };
type Deps = ConstructorParameters<typeof Orchestrator>[0];

/** Orchestrateur câblé sur des dépendances factices et un dossier temporaire (copie de la fixture DEPOT.md). */
async function setup(settings?: { auditRetries?: number; auditRetryDelayMs?: number; dailyDepositLimit?: number }) {
  const root = await mkdtemp(join(tmpdir(), "desk-orch-"));
  const runsDir = join(root, "runs");
  await copyFile(join(FIXTURES, "DEPOT.md"), join(root, "DEPOT.md"));
  await mkdir(join(root, "articles"));
  const ctx = {
    root,
    runsDir,
    clock: Date.UTC(2026, 10, 29, 12, 0, 0),
    nextDraw: drawResponse("T1", "Premier texte à vérifier"),
    published: [] as Array<{ titre: string; url: string; date_publication: string; contributeur: string }>,
    siteDown: false,
    etat: { total: 1381, deposes: 58, restants: 1323 },
    // Réponses /api/etat à rendre dans l'ordre des appels, avant `etat` : permet de les résoudre dans l'ordre voulu.
    etatReplies: [] as Array<Promise<{ total: number; deposes: number; restants: number }>>,
    templateDown: false,
    launched: [] as Launched[],
    alive: new Set<number>(),
    stopped: [] as Array<number | undefined>,
    audits: [] as string[],
    auditResults: [] as AuditResult[],
    deposits: [] as Array<{ run: RunRecord; verification: string; replayed: boolean }>,
    // Corbeille factice : chaque appel est noté ; `trashError` fait échouer le prochain appel.
    trashed: [] as string[][],
    trashError: null as Error | null,
    depositOutcome: (): DepositOutcome => ({ status: "deposited", depotId: "abcd1234" }),
    events: [] as DeskEvent[],
    nextPid: 4242,
    deps: undefined as unknown as Deps,
    orch: undefined as unknown as Orchestrator,
  };
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.includes("/api/tirage")) return Response.json(ctx.nextDraw);
    if (url.includes("/api/etat")) {
      if (ctx.siteDown) return new Response("down", { status: 503 });
      const queued = ctx.etatReplies.shift();
      return Response.json(queued ? await queued : ctx.etat);
    }
    if (url.includes("/api/publies")) {
      if (ctx.siteDown) return new Response("down", { status: 503 });
      return Response.json(ctx.published);
    }
    if (url.endsWith("/participer/")) {
      if (ctx.templateDown) return new Response("down", { status: 503 });
      return new Response('<script src="/participer.js?v=7"></script>');
    }
    if (url.includes("/participer.js")) return new Response(await readFile(join(FIXTURES, "participer.js"), "utf8"));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  ctx.deps = {
    root,
    runsDir,
    now: () => ctx.clock,
    fetchImpl,
    launch: (cmd, logPath, exitPath, cwd) => {
      const pid = ctx.nextPid++;
      ctx.launched.push({ cmd, logPath, exitPath, cwd });
      ctx.alive.add(pid);
      return pid;
    },
    isAlive: (pid) => pid !== undefined && ctx.alive.has(pid),
    stop: (pid) => {
      ctx.stopped.push(pid);
      if (pid !== undefined) ctx.alive.delete(pid); // un processus arrêté meurt
    },
    audit: async (slug) => {
      ctx.audits.push(slug);
      return ctx.auditResults.shift() ?? green;
    },
    deposit: async (run, verification, opts) => {
      ctx.deposits.push({ run, verification, replayed: opts.replayed });
      return ctx.depositOutcome();
    },
    // Déplace vraiment les fichiers vers un dossier d'essai : ce qui part « à la corbeille » n'existe plus ensuite.
    trash: async (paths) => {
      if (ctx.trashError) throw ctx.trashError;
      ctx.trashed.push(paths);
      const bin = join(root, "trash-bin");
      await mkdir(bin, { recursive: true });
      for (const path of paths) await rename(path, join(bin, ctx.trashed.length + "-" + basename(path)));
    },
    logsDir: join(root, "logs"),
    emit: (e) => ctx.events.push(e),
    settings,
  };
  ctx.orch = new Orchestrator(ctx.deps);
  await ctx.orch.reconcile();
  return ctx;
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** Simule un redémarrage du serveur : nouvel orchestrateur sur le même dossier, avec des dépendances ajustées. */
function restart(ctx: Ctx, override: Partial<Deps> = {}): Orchestrator {
  ctx.orch = new Orchestrator({ ...ctx.deps, ...override });
  return ctx.orch;
}

/** Tire puis lance un texte ; rend le run. */
async function launchText(ctx: Ctx, id: string, title: string, agent = AGENT): Promise<RunRecord> {
  ctx.nextDraw = drawResponse(id, title);
  const drawn = await ctx.orch.draw();
  if ("finished" in drawn) throw new Error("unexpected end of draw");
  return ctx.orch.launch(drawn.id, agent);
}

/** Empreinte du VERIFICATION.md courant, telle que l'audit la fige. */
async function hashOf(ctx: Ctx, slug: string): Promise<string> {
  const text = await readFile(join(ctx.root, "articles", slug, "VERIFICATION.md"), "utf8");
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

const depotText = (ctx: Ctx) => readFile(join(ctx.root, "DEPOT.md"), "utf8");
const FIXTURE_DEPOT = readFile(join(FIXTURES, "DEPOT.md"), "utf8");

/** DEPOT.md attendu : la ligne s'insère juste après la dernière ligne du tableau, le reste du texte est inchangé. */
async function fixtureWithRow(row: string): Promise<string> {
  const lines = (await FIXTURE_DEPOT).split("\n");
  const lastTable = lines.map((l) => l.startsWith("|")).lastIndexOf(true);
  lines.splice(lastTable + 1, 0, row);
  return lines.join("\n");
}

/** Simule la fin de l'agent : code de sortie écrit, processus mort, VERIFICATION.md posé, ligne DEPOT.md à done. */
async function finishAgent(ctx: Ctx, run: RunRecord, code = 0, opts: { rowDone?: boolean } = {}) {
  await writeFile(run.exitPath, code + "\n");
  ctx.alive.delete(run.pid as number);
  if (code === 0) await writeFile(join(ctx.root, "articles", run.slug, "VERIFICATION.md"), "Vérification de " + run.title + "\n");
  if (opts.rowDone ?? true) {
    const md = await depotText(ctx);
    await writeFile(join(ctx.root, "DEPOT.md"), md.replace("| NA | todo |", "| NA | done |"));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

const runOf = (ctx: Ctx, slug: string) => ctx.orch.snapshot().rows.find((r) => r.run?.slug === slug)?.run as RunRecord;
const storedRun = async (ctx: Ctx, slug: string) => (await loadRuns(ctx.runsDir)).find((r) => r.slug === slug) as RunRecord;

function makeRun(slug: string, textId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    slug,
    folder: "articles/" + slug + "/",
    textId,
    jeton: "j",
    drawnAt: 1,
    title: slug,
    url: "https://www.conspiracywatch.info/" + slug + ".html",
    date: null,
    agentId: AGENT,
    delaiMinS: 120,
    logPath: "/nonexistent/" + slug + ".log",
    exitPath: "/nonexistent/" + slug + ".exit",
    startedAt: 1,
    status: "running",
    auditAttempts: 0,
    depositAttempts: 0,
    history: [{ at: 1, status: "running" }],
    ...overrides,
  };
}

/** Marque toutes les lignes todo comme done, pose VERIFICATION.md et un code de sortie 0 pour ces runs. */
async function finishAll(ctx: Ctx, runs: RunRecord[]) {
  for (const run of runs) {
    await writeFile(run.exitPath, "0\n");
    ctx.alive.delete(run.pid as number);
    await writeFile(join(ctx.root, "articles", run.slug, "VERIFICATION.md"), "v " + run.slug);
  }
  await writeFile(join(ctx.root, "DEPOT.md"), (await depotText(ctx)).replaceAll("| NA | todo |", "| NA | done |"));
}

describe("orchestrator", () => {
  test("daily quota counts deposits of the Paris day and runs still heading to a deposit", async () => {
    const ctx = await setup();
    // ctx.clock : 29/11 13:00 à Paris. 23:30 UTC le 28/11 = 00:30 le 29/11 à Paris (compte), 22:30 UTC = 23:30 le 28/11 (ne compte pas).
    const at = (utcMs: number, status: RunStatus) => ({ at: utcMs, status });
    const afterMidnight = Date.UTC(2026, 10, 28, 23, 30);
    const beforeMidnight = Date.UTC(2026, 10, 28, 22, 30);
    await saveRun(ctx.runsDir, makeRun("today", "Q1", { status: "published", history: [at(afterMidnight, "deposited"), at(ctx.clock, "published")] }));
    await saveRun(ctx.runsDir, makeRun("yesterday", "Q2", { status: "deposited", history: [at(beforeMidnight, "deposited")] }));
    await saveRun(ctx.runsDir, makeRun("refused", "Q3", { status: "deposit_refused", history: [at(beforeMidnight, "deposit_refused")] }));
    await saveRun(ctx.runsDir, makeRun("failed", "Q4", { status: "audit_failed", history: [at(ctx.clock, "audit_failed")] }));
    const fresh = restart(ctx);
    await fresh.reconcile();
    expect(fresh.snapshot().quota).toEqual({ used: 2, limit: CONFIG.dailyDepositLimit });
  });

  test("draw and launch are refused once the daily quota is reached", async () => {
    const ctx = await setup({ dailyDepositLimit: 1 });
    ctx.nextDraw = drawResponse("T1", "Premier texte");
    const first = (await ctx.orch.draw()) as { id: string };
    ctx.nextDraw = drawResponse("T2", "Second texte");
    const second = (await ctx.orch.draw()) as { id: string };
    await ctx.orch.launch(first.id, AGENT);
    expect(ctx.orch.snapshot().quota).toEqual({ used: 1, limit: 1 });
    await expect(ctx.orch.launch(second.id, AGENT)).rejects.toThrow(/quota du jour atteint \(1\/1/);
    await expect(ctx.orch.draw()).rejects.toBeInstanceOf(LaunchError);
    expect(ctx.launched).toHaveLength(1);
  });

  test("launch writes mission, depot row and run then starts the agent", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    const slug = "premier-texte-a-verifier";

    // MISSION.md : modèle du site rendu
    const mission = await readFile(join(ctx.root, "articles", slug, "MISSION.md"), "utf8");
    expect(mission).toContain("Titre : Premier texte à vérifier");
    expect(mission).toContain("Date de publication : 2015-03-25");
    expect(mission).toContain("Adresse : https://www.conspiracywatch.info/T1.html");
    expect(mission).not.toContain("$\u007b");

    // DEPOT.md : fixture + exactement une ligne
    const today = new Date(ctx.clock);
    const date = String(today.getDate()).padStart(2, "0") + "-" + String(today.getMonth() + 1).padStart(2, "0") + "-" + today.getFullYear();
    const expectedRow = "| Premier texte à vérifier | \x60articles/" + slug + "/\x60 | " + date + " | NA | todo |";
    expect(await depotText(ctx)).toBe(await fixtureWithRow(expectedRow));

    // agent : commande exacte, cwd = racine
    expect(ctx.launched).toHaveLength(1);
    expect(ctx.launched[0].cmd).toEqual([
      CONFIG.bins.claude,
      "-p", "Utilise la skill conspiracy-debunk pour vérifier le dossier articles/" + slug + "/.",
      "--model", "claude-opus-5-5",
      "--effort", "medium",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
    ]);
    expect(ctx.launched[0].cwd).toBe(ctx.root);

    // run enregistré avec le pid
    expect(run.pid).toBe(4242);
    expect(run.status).toBe("running");
    const stored = await storedRun(ctx, slug);
    expect(stored.pid).toBe(4242);
    expect(stored.textId).toBe("T1");
    expect(stored.jeton).toBe("T1.1795958094.fake-signature-for-tests");
    expect(stored.logPath).toBe(ctx.launched[0].logPath);
    expect(stored.exitPath).toBe(ctx.launched[0].exitPath);
    expect(ctx.orch.snapshot().rows.at(-1)?.agentLabel).toBe(AGENT_PRESETS[AGENT].label);
  });

  test("launch refuses empty slug and existing folder", async () => {
    const ctx = await setup();
    const before = await depotText(ctx);

    ctx.nextDraw = drawResponse("T0", "?!…");
    const empty = (await ctx.orch.draw()) as { id: string };
    await expect(ctx.orch.launch(empty.id, AGENT)).rejects.toBeInstanceOf(LaunchError);

    await mkdir(join(ctx.root, "articles", "premier-texte-a-verifier"));
    ctx.nextDraw = drawResponse("T1", "Premier texte à vérifier");
    const taken = (await ctx.orch.draw()) as { id: string };
    await expect(ctx.orch.launch(taken.id, AGENT)).rejects.toThrow(/existe déjà/);

    await expect(ctx.orch.launch("never-drawn", AGENT)).rejects.toBeInstanceOf(LaunchError);
    await expect(ctx.orch.launch(taken.id, "no-such-agent")).rejects.toBeInstanceOf(LaunchError);

    expect(await depotText(ctx)).toBe(before);
    expect(await readdir(join(ctx.root, "articles", "premier-texte-a-verifier"))).toEqual([]);
    expect(await readdir(join(ctx.root, "articles"))).toEqual(["premier-texte-a-verifier"]);
    expect(existsSync(ctx.runsDir)).toBe(false);
    expect(ctx.launched).toHaveLength(0);
  });

  test("launch surfaces a LaunchError when the prompt template cannot be fetched", async () => {
    const ctx = await setup();
    ctx.templateDown = true;
    const before = await depotText(ctx);
    ctx.nextDraw = drawResponse("T1", "Premier texte à vérifier");
    const drawn = (await ctx.orch.draw()) as { id: string };
    await expect(ctx.orch.launch(drawn.id, AGENT)).rejects.toThrow(/modèle de prompt/);
    expect(await depotText(ctx)).toBe(before);
    expect(existsSync(join(ctx.root, "articles", "premier-texte-a-verifier"))).toBe(false);
    expect(ctx.launched).toHaveLength(0);
  });

  test("launch is exclusive under concurrency", async () => {
    const ctx = await setup();
    ctx.nextDraw = drawResponse("T1", "Premier texte à vérifier");
    const drawn = (await ctx.orch.draw()) as { id: string };
    const results = await Promise.allSettled([ctx.orch.launch(drawn.id, AGENT), ctx.orch.launch(drawn.id, AGENT)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(LaunchError);
    expect(ctx.launched).toHaveLength(1);
    const rows = (await depotText(ctx)).split("\n").filter((l) => l.includes("premier-texte-a-verifier"));
    expect(rows).toHaveLength(1);
  });

  test("concurrent launches of different texts both land in DEPOT.md", async () => {
    const ctx = await setup();
    ctx.nextDraw = drawResponse("A1", "Texte alpha");
    const a = (await ctx.orch.draw()) as { id: string };
    ctx.nextDraw = drawResponse("B1", "Texte beta");
    const b = (await ctx.orch.draw()) as { id: string };
    await Promise.all([ctx.orch.launch(a.id, AGENT), ctx.orch.launch(b.id, AGENT)]);
    const md = await depotText(ctx);
    expect(md).toContain("articles/texte-alpha/");
    expect(md).toContain("articles/texte-beta/");
    expect(parseDepot(md)).toHaveLength(8);
    expect(parseDepot(md).slice(0, 6)).toEqual(parseDepot(await FIXTURE_DEPOT));
  });

  test("draw excludes ids of runs and of session draws", async () => {
    const ctx = await setup();
    await saveRun(ctx.runsDir, makeRun("old-run", "OLD1"));
    const urls: string[] = [];
    const orch = restart(ctx, {
      fetchImpl: (async (input: any) => {
        // seuls les tirages comptent : la relecture des compteurs du site passe par le même fetch
        if (String(input).includes("/api/tirage")) urls.push(String(input));
        return Response.json(drawResponse("Z9", "Autre"));
      }) as typeof fetch,
    });
    await orch.reconcile();
    await orch.draw();
    await orch.draw();
    expect(decodeURIComponent(urls[0])).toContain("sauf=OLD1");
    expect(decodeURIComponent(urls[1])).toContain("sauf=OLD1,Z9");
  });

  test("dead pid without exit file is agent_failed", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    ctx.alive.delete(run.pid as number);
    await ctx.orch.tick();
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("agent_failed");
    expect(after.history.at(-1)?.note).toBe("processus disparu sans code de sortie");
    expect(ctx.audits).toEqual([]);
  });

  test("reconcile marks a run without pid as interrupted launch", async () => {
    const ctx = await setup();
    await saveRun(ctx.runsDir, makeRun("half-launched", "H1"));
    const fresh = restart(ctx);
    await fresh.reconcile();
    expect(fresh.snapshot().running).toHaveLength(0);
    const stored = await storedRun(ctx, "half-launched");
    expect(stored.status).toBe("agent_failed");
    expect(stored.history.at(-1)?.note).toBe("lancement interrompu");
  });

  test("handoff marks awaiting_human", async () => {
    const ctx = await setup();
    let handoff: (() => void) | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const orch = restart(ctx, {
      deposit: async (_run, _verification, opts) => {
        handoff = opts.onHandoff;
        await gate;
        return { status: "deposited", depotId: "abcd1234" };
      },
    });
    await orch.reconcile();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await orch.tick();
    await waitFor(() => handoff !== undefined); // le dépôt tourne en tâche de fond
    expect(runOf(ctx, run.slug).status).toBe("depositing");
    expect(runOf(ctx, run.slug).depositInFlight).toBe(true);
    handoff?.();
    await waitFor(() => runOf(ctx, run.slug).status === "awaiting_human");
    await waitFor(async () => (await storedRun(ctx, run.slug)).status === "awaiting_human"); // l'écriture suit l'état mémoire
    expect(orch.snapshot().running.map((r) => r.run.slug)).toContain(run.slug);
    release();
    await orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("deposited");
  });

  test("reconcile re-audits an auditing run", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    // état laissé par un serveur mort pendant l'audit
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "auditing", history: [{ at: 1, status: "auditing" }] });
    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(ctx.audits).toEqual([run.slug]);
    expect(ctx.deposits).toHaveLength(1);
    expect(ctx.deposits[0].replayed).toBe(false);
    expect(runOf(ctx, run.slug).status).toBe("deposited");
  });

  test("historical row is published by mission url", async () => {
    const ctx = await setup();
    const slug = "la-pensee-a-lere-du-ragot-planetaire";
    await mkdir(join(ctx.root, "articles", slug));
    await copyFile(join(FIXTURES, "MISSION-la-pensee.md"), join(ctx.root, "articles", slug, "MISSION.md"));
    ctx.published = [
      {
        titre: "La pensée à l'ère du ragot planétaire",
        url: "https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html",
        date_publication: "2026-11-28",
        contributeur: "un lecteur",
      },
    ];
    await ctx.orch.refreshPublished();
    const snap = ctx.orch.snapshot();
    const row = snap.rows.find((r) => r.folder === "articles/" + slug + "/");
    expect(row?.published).toBe(true);
    // le lien « Ouvrir sur Conspiracy Watch » des lignes historiques vient de MISSION.md
    expect(row?.url).toBe("https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html");
    expect(row?.agentLabel).toBe("inconnu");
    expect(snap.rows.filter((r) => r.published)).toHaveLength(1);
    expect(snap.mine.deposited).toBe(6);
    expect(snap.mine.published).toBe(1);
    expect(snap.site).toEqual({ total: 1381, deposes: 58, restants: 1323 });
  });

  test("historical rows take their agent from attributions.json, ignoring malformed entries", async () => {
    const ctx = await setup();
    await writeFile(
      join(ctx.root, "attributions.json"),
      JSON.stringify({
        agents: {
          "articles/boston-les-theories-conspirationnistes-fleurissent/": "Opus",
          "articles/la-pensee-a-lere-du-ragot-planetaire": "agy",
          "articles/alex-jones-et-la-guerre-civile-l-echec-d-une-prophetie/": 42,
          "articles/venezuela-l-opposant-henrique-capriles-cible-de-la-theorie-du-complot/": AGENT,
        },
      }),
    );
    const fresh = restart(ctx);
    await fresh.reconcile();
    const label = (slug: string) => fresh.snapshot().rows.find((r) => r.folder === "articles/" + slug + "/")?.agentLabel;
    expect(label("boston-les-theories-conspirationnistes-fleurissent")).toBe("Opus");
    // clé sans slash final : même dossier
    expect(label("la-pensee-a-lere-du-ragot-planetaire")).toBe("agy");
    // un id de préréglage donne son étiquette
    expect(label("venezuela-l-opposant-henrique-capriles-cible-de-la-theorie-du-complot")).toBe(AGENT_PRESETS[AGENT].label);
    expect(label("alex-jones-et-la-guerre-civile-l-echec-d-une-prophetie")).toBe("inconnu");
    expect(label("conspire-theme-de-l-edition-2008-du-festival-transmediale-de-berlin")).toBe("inconnu");
  });

  test("an unreadable attributions.json leaves every historical row unknown", async () => {
    const ctx = await setup();
    await writeFile(join(ctx.root, "attributions.json"), "{ pas du json");
    const fresh = restart(ctx);
    await fresh.reconcile();
    expect(fresh.snapshot().rows.every((r) => r.agentLabel === "inconnu")).toBe(true);
  });

  test("verificationPath knows runs and historical rows only", async () => {
    const ctx = await setup();
    const slug = "la-pensee-a-lere-du-ragot-planetaire";
    await mkdir(join(ctx.root, "articles", slug));
    expect(ctx.orch.verificationPath(slug)).toBeNull(); // ligne connue, fichier absent
    await writeFile(join(ctx.root, "articles", slug, "VERIFICATION.md"), "x");
    expect(ctx.orch.verificationPath(slug)).toBe(join(ctx.root, "articles", slug, "VERIFICATION.md"));
    expect(ctx.orch.verificationPath("..")).toBeNull();
    expect(ctx.orch.verificationPath("inconnu")).toBeNull();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await writeFile(join(ctx.root, "articles", run.slug, "VERIFICATION.md"), "y");
    expect(ctx.orch.verificationPath(run.slug)).toBe(join(ctx.root, "articles", run.slug, "VERIFICATION.md"));
  });

  test("site failures never throw and refreshPublished keeps the previous counters", async () => {
    const ctx = await setup();
    ctx.siteDown = true;
    await ctx.orch.refreshPublished();
    expect(ctx.orch.snapshot().site).toBeNull();
    ctx.siteDown = false;
    await ctx.orch.refreshPublished();
    expect(ctx.orch.snapshot().site).toEqual({ total: 1381, deposes: 58, restants: 1323 });
    ctx.siteDown = true;
    await ctx.orch.refreshPublished();
    expect(ctx.orch.snapshot().site).toEqual({ total: 1381, deposes: 58, restants: 1323 });
    await ctx.orch.tick();
  });

  test("green audit deposits once and writes depot id", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const rowBefore = (await depotText(ctx)).split("\n").find((l) => l.includes(run.slug)) as string;
    expect(rowBefore).toContain("| NA | done |");

    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    await ctx.orch.tick();
    await ctx.orch.whenIdle();

    expect(ctx.audits).toEqual([run.slug]);
    expect(ctx.deposits).toHaveLength(1);
    expect(ctx.deposits[0].verification).toBe("Vérification de Premier texte à vérifier\n");
    expect(ctx.deposits[0].replayed).toBe(false);
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("deposited");
    expect(after.depotId).toBe("abcd1234");
    expect(after.depositAttempts).toBe(1);
    expect(after.depositInFlight).toBe(false);
    expect((await storedRun(ctx, run.slug)).status).toBe("deposited");
    // seule la cellule depot_id de la ligne change
    expect(await depotText(ctx)).toBe(await fixtureWithRow(rowBefore.replace("| NA | done |", "| abcd1234 | done |")));
    expect(ctx.orch.snapshot().mine.deposited).toBe(7);
  });

  test("exit 0 with in-progress row is audit_failed", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run, 0, { rowDone: false });
    const md = await depotText(ctx);
    await writeFile(join(ctx.root, "DEPOT.md"), md.replace("| NA | todo |", "| NA | in-progress |"));
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("audit_failed");
    expect(after.history.at(-1)?.note).toContain("in-progress");
    expect(ctx.deposits).toHaveLength(0);
  });

  test("failed audit code is audit_failed and keeps the audit output", async () => {
    const ctx = await setup();
    ctx.auditResults.push(failed);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("audit_failed");
    expect(after.lastAudit?.output).toBe("[ERREUR] tiret cadratin");
    expect(ctx.deposits).toHaveLength(0);
  });

  test("non-zero exit is agent_failed with log tail", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    const lines = Array.from({ length: 30 }, (_, i) => "ligne " + (i + 1));
    await writeFile(run.logPath, lines.join("\n") + "\n");
    await finishAgent(ctx, run, 3);
    await ctx.orch.tick();
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("agent_failed");
    const note = after.history.at(-1)?.note as string;
    expect(note).toContain("code de sortie 3");
    expect(note.split("\n").slice(1)).toEqual(lines.slice(10)); // exactement les 20 dernières lignes
    expect(ctx.audits).toEqual([]);
  });

  test("incomplete audit retries three times then waits for human", async () => {
    const ctx = await setup({ auditRetries: 3, auditRetryDelayMs: 10 * MINUTE });
    ctx.auditResults.push(incomplete, incomplete, incomplete, incomplete);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const t0 = ctx.clock;

    await ctx.orch.tick(); // audit initial
    expect(ctx.audits).toHaveLength(1);
    expect(runOf(ctx, run.slug).status).toBe("auditing");
    expect(runOf(ctx, run.slug).nextAuditAt).toBe(t0 + 10 * MINUTE);

    ctx.clock = t0 + 5 * MINUTE;
    await ctx.orch.tick();
    expect(ctx.audits).toHaveLength(1); // pas encore l'heure

    for (const [index, minutes] of [10, 20, 30].entries()) {
      ctx.clock = t0 + minutes * MINUTE;
      await ctx.orch.tick();
      expect(ctx.audits).toHaveLength(index + 2);
    }
    const waiting = runOf(ctx, run.slug);
    expect(waiting.status).toBe("audit_incomplete");
    expect(waiting.nextAuditAt).toBeUndefined();
    expect(ctx.deposits).toHaveLength(0);

    ctx.clock = t0 + 60 * MINUTE;
    await ctx.orch.tick();
    expect(ctx.audits).toHaveLength(4); // plus de rejeu automatique

    await ctx.orch.depositAnyway(run.slug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(runOf(ctx, run.slug).status).toBe("deposited");
  });

  test("incomplete audit that turns green on retry deposits", async () => {
    const ctx = await setup({ auditRetries: 3, auditRetryDelayMs: 10 * MINUTE });
    ctx.auditResults.push(incomplete, green);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    ctx.clock += 10 * MINUTE;
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
  });

  test("relaunch passes audit output and resume id", async () => {
    const ctx = await setup();
    ctx.auditResults.push(failed);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    // le flux de l'agent donne l'identifiant de session
    await writeFile(run.logPath, JSON.stringify({ type: "system", subtype: "init", session_id: "sess-42" }) + "\n");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("audit_failed");
    expect(runOf(ctx, run.slug).sessionId).toBe("sess-42");

    const again = await ctx.orch.relaunch(run.slug);
    expect(again.status).toBe("running");
    expect(again.pid).toBe(4243);
    expect(ctx.launched).toHaveLength(2);
    const preset = AGENT_PRESETS[AGENT];
    expect(ctx.launched[1].cmd).toEqual(buildAgentCommand(preset, buildPrompt(run.slug, "[ERREUR] tiret cadratin"), "sess-42"));
    expect(ctx.launched[1].cmd).toContain("--resume");
    expect(ctx.launched[1].cmd[2]).toContain("Le dernier audit a échoué avec : [ERREUR] tiret cadratin");
    expect(ctx.launched[1].cwd).toBe(ctx.root);
    // l'ancien code de sortie ne doit pas faire croire à une fin immédiate
    expect(existsSync(run.exitPath)).toBe(false);
    expect(await storedRun(ctx, run.slug)).toMatchObject({ status: "running", pid: 4243, auditAttempts: 0 });
    // DEPOT.md : pas une ligne de plus
    expect((await depotText(ctx)).split("\n").filter((l) => l.includes(run.slug))).toHaveLength(1);
    await expect(ctx.orch.relaunch(run.slug)).rejects.toBeInstanceOf(InvalidStateError);
  });

  test("refused deposit pauses the queue", async () => {
    const ctx = await setup();
    const first = await launchText(ctx, "A1", "Texte alpha");
    const second = await launchText(ctx, "B1", "Texte beta");
    ctx.depositOutcome = () =>
      ctx.deposits.length === 1
        ? { status: "deposit_refused", message: "captcha refusé", stopQueue: true }
        : { status: "deposited", depotId: "feed0002" };
    await finishAll(ctx, [first, second]);

    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1); // un seul dépôt, jamais deux à la fois
    // L'ordre de départ suit la fin des audits : on identifie le run refusé par le dépôt enregistré, pas par l'ordre de lancement.
    const refusedSlug = ctx.deposits[0]!.run.slug;
    const waiting = [first, second].find((run) => run.slug !== refusedSlug)!;
    expect(ctx.orch.snapshot().queuePaused).toBe(true);
    expect(runOf(ctx, refusedSlug).status).toBe("deposit_refused");
    expect(runOf(ctx, refusedSlug).siteMessage).toBe("captcha refusé");
    expect(runOf(ctx, waiting.slug).status).toBe("deposit_queued");
    expect(await depotText(ctx)).not.toContain("feed0002");

    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1); // toujours en pause

    await ctx.orch.resumeQueue();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(2);
    expect(ctx.deposits[1]!.run.slug).toBe(waiting.slug);
    expect(runOf(ctx, waiting.slug).status).toBe("deposited");
    expect(ctx.orch.snapshot().queuePaused).toBe(false);
  });

  test("deposits never overlap", async () => {
    const ctx = await setup();
    let concurrent = 0;
    let maxConcurrent = 0;
    const orch = restart(ctx, {
      deposit: async (run, verification, opts) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        ctx.deposits.push({ run, verification, replayed: opts.replayed });
        await sleep(10);
        concurrent--;
        return { status: "deposited", depotId: "id" + ctx.deposits.length + "000000" };
      },
    });
    await orch.reconcile();
    const runs = [await launchText(ctx, "A1", "Texte alpha"), await launchText(ctx, "B1", "Texte beta"), await launchText(ctx, "C1", "Texte gamma")];
    await finishAll(ctx, runs);
    await orch.tick();
    await orch.whenIdle();
    expect(ctx.deposits).toHaveLength(3);
    expect(maxConcurrent).toBe(1);
    const md = await depotText(ctx);
    for (const n of [1, 2, 3]) expect(md).toContain("id" + n + "000000"); // trois écritures de DEPOT.md, aucune perdue
  });

  test("queued deposit (425) waits for its delay", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () =>
      ctx.deposits.length === 1 ? { status: "deposit_queued", message: "trop tôt", retryAfterS: 90 } : { status: "deposited", depotId: "cafe0003" };
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(runOf(ctx, run.slug).status).toBe("deposit_queued");

    ctx.clock += 30_000;
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);

    ctx.clock += 61_000;
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(2);
    expect(runOf(ctx, run.slug).status).toBe("deposited");
  });

  test("200 without a usable depot id is needs_check and writes nothing", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "deposited" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const before = await depotText(ctx);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("needs_check");
    expect(await depotText(ctx)).toBe(before);
  });

  test("reconcile replays in-flight deposit as needs_check on 409", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    // état laissé par un serveur mort en plein dépôt
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "depositing", depositInFlight: true, depositAttempts: 1, verificationHash: await hashOf(ctx, run.slug) });
    const before = await depotText(ctx);
    const fresh = restart(ctx, {
      deposit: async (r, verification, opts) => {
        ctx.deposits.push({ run: r, verification, replayed: opts.replayed });
        return { status: opts.replayed ? "needs_check" : "conflict", message: "déjà déposé" };
      },
    });
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(ctx.deposits[0].replayed).toBe(true);
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("needs_check");
    expect(after.depositAttempts).toBe(2);
    expect(await depotText(ctx)).toBe(before); // aucun numéro écrit
  });

  test("reconcile leaves awaiting_human alone until the deposit is retried", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "awaiting_human", depositInFlight: true, depositAttempts: 1, verificationHash: await hashOf(ctx, run.slug) });
    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(0);
    expect(runOf(ctx, run.slug).status).toBe("awaiting_human");

    await fresh.retryDeposit(run.slug);
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(ctx.deposits[0].replayed).toBe(true); // la requête a pu partir avant la coupure
  });

  test("retryDeposit after deposit_error is a first attempt", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => (ctx.deposits.length === 1 ? { status: "deposit_error", message: "dry run" } : { status: "deposited", depotId: "beef0004" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("deposit_error");
    await ctx.orch.retryDeposit(run.slug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits[1].replayed).toBe(false);
    expect(runOf(ctx, run.slug).status).toBe("deposited");
    await expect(ctx.orch.retryDeposit(run.slug)).rejects.toBeInstanceOf(InvalidStateError);
  });

  test("stop kills the process group", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await ctx.orch.stop(run.slug);
    expect(ctx.stopped).toEqual([run.pid]);
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("agent_failed");
    expect(after.history.at(-1)?.note).toBe("arrêté");
    expect((await storedRun(ctx, run.slug)).status).toBe("agent_failed");
    // le code de sortie 143 qui suit ne ressuscite pas le run
    await writeFile(run.exitPath, "143\n");
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).history.filter((h) => h.status === "agent_failed")).toHaveLength(1);
    await expect(ctx.orch.stop(run.slug)).rejects.toBeInstanceOf(InvalidStateError);
  });

  test("published refresh marks eRom rows", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("deposited");

    // fixture publies.json + un dépôt d'eRom pour notre texte
    const published = JSON.parse(await readFile(join(FIXTURES, "publies.json"), "utf8"));
    published.push({ titre: run.title, url: run.url, date_publication: "2026-11-30", contributeur: "eRom" });
    ctx.published = published;
    await ctx.orch.refreshPublished();

    expect(runOf(ctx, run.slug).status).toBe("published");
    expect((await storedRun(ctx, run.slug)).status).toBe("published");
    const snap = ctx.orch.snapshot();
    expect(snap.mine.published).toBe(1);
    expect(snap.mine.deposited).toBe(7);
    expect(snap.rows.at(-1)?.published).toBe(true);

    // une ligne sans numéro de dépôt n'est jamais publiée, même si son URL figure dans la liste
    const other = await launchText(ctx, "T2", "Second texte");
    ctx.published = [...published, { titre: other.title, url: other.url, date_publication: "2026-11-30", contributeur: "un lecteur" }];
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, other.slug).status).toBe("running");
    expect(ctx.orch.snapshot().mine.published).toBe(1);
  });

  test("tick reads logs incrementally and emits each event once", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    const init = JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" });
    const text1 = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "je lis la page" }] } });
    const text2 = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "je vérifie" }] } });
    await writeFile(run.logPath, init + "\n" + text1 + "\n" + text2.slice(0, 20)); // dernière ligne coupée
    await ctx.orch.tick();
    expect(ctx.orch.progress(run.slug).map((e) => e.text)).toEqual(["session", "je lis la page"]);
    await ctx.orch.tick();
    expect(ctx.orch.progress(run.slug)).toHaveLength(2); // rien de relu
    await writeFile(run.logPath, init + "\n" + text1 + "\n" + text2 + "\n");
    await ctx.orch.tick();
    expect(ctx.orch.progress(run.slug).map((e) => e.text)).toEqual(["session", "je lis la page", "je vérifie"]);
    const emitted = ctx.events.filter((e) => e.type === "progress" && e.slug === run.slug);
    expect(emitted).toHaveLength(3);
    const live = ctx.orch.snapshot().running.find((r) => r.run.slug === run.slug);
    expect(live?.lastEvent?.text).toBe("je vérifie");
    expect(runOf(ctx, run.slug).sessionId).toBe("sess-1");
  });

  test("final log line without newline is read when the agent ends", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "terminé" });
    await writeFile(run.logPath, result); // pas de saut de ligne final
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    expect(ctx.orch.progress(run.slug).map((e) => e.kind)).toEqual(["result"]);
  });

  test("tick is safe against re-entrance", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await Promise.all([ctx.orch.tick(), ctx.orch.tick(), ctx.orch.tick()]);
    await ctx.orch.whenIdle();
    expect(ctx.audits).toHaveLength(1);
    expect(ctx.deposits).toHaveLength(1);
  });

  test("deposit id missing from DEPOT.md is written again by tick", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    // une coupure ou une édition de la skill a remis NA dans la ligne
    await writeFile(join(ctx.root, "DEPOT.md"), (await depotText(ctx)).replace("abcd1234", "NA"));
    await ctx.orch.tick();
    expect(await depotText(ctx)).toContain("| abcd1234 | done |");
  });

  test("launch failure at spawn marks the run agent_failed and surfaces a LaunchError", async () => {
    const ctx = await setup();
    const failing = restart(ctx, {
      launch: () => {
        throw new Error("spawn boom");
      },
    });
    await failing.reconcile();
    ctx.nextDraw = drawResponse("T1", "Premier texte à vérifier");
    const drawn = (await failing.draw()) as { id: string };
    await expect(failing.launch(drawn.id, AGENT)).rejects.toThrow(/spawn boom/);
    const run = failing.snapshot().rows.at(-1)?.run as RunRecord;
    expect(run.status).toBe("agent_failed");
    expect(await storedRun(ctx, run.slug)).toMatchObject({ status: "agent_failed" });
  });
  test("tick racing relaunch never leaves a live agent on a non-running run", async () => {
    const ctx = await setup();
    ctx.auditResults.push(failed);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("audit_failed");
    const auditsBefore = ctx.audits.length;

    for (let i = 0; i < 30; i++) {
      // l'ancien code de sortie est encore sur disque quand le tick et la relance se croisent
      await writeFile(run.exitPath, "0\n");
      await Promise.all([ctx.orch.tick(), ctx.orch.relaunch(run.slug)]);
      const after = runOf(ctx, run.slug);
      expect(after.status).toBe("running");
      expect(after.pid).toBeDefined();
      expect(ctx.alive.has(after.pid as number)).toBe(true);
      expect(ctx.alive.size).toBe(1);
      await ctx.orch.tick(); // un tick postérieur ne conclut pas non plus sur l'ancien code de sortie
      expect(runOf(ctx, run.slug).status).toBe("running");
      await ctx.orch.stop(run.slug);
      expect(ctx.alive.size).toBe(0);
    }
    expect(ctx.audits).toHaveLength(auditsBefore);
    expect(ctx.deposits).toHaveLength(0);
  });

  test("two concurrent relaunches start one agent", async () => {
    const ctx = await setup();
    ctx.auditResults.push(failed);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    const results = await Promise.allSettled([ctx.orch.relaunch(run.slug), ctx.orch.relaunch(run.slug)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(ctx.launched).toHaveLength(2); // lancement initial + une seule relance
  });

  test("stop during the launch preparation starts no agent", async () => {
    const ctx = await setup();
    let stopping: Promise<void> | undefined;
    const orch = restart(ctx, {
      emit: (e) => {
        // premier instantané où le run existe sans pid : le lancement est en préparation
        const pending = e.type === "snapshot" && e.snapshot.running.find((r) => r.run.pid === undefined);
        if (pending && !stopping) stopping = orch.stop(pending.run.slug);
      },
    });
    await orch.reconcile();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await stopping;
    expect(stopping).toBeDefined();
    expect(ctx.launched).toHaveLength(0);
    expect(ctx.alive.size).toBe(0);
    expect(run.status).toBe("agent_failed");
    expect(runOf(ctx, run.slug).history.at(-1)?.note).toBe("arrêté");
    expect((await storedRun(ctx, run.slug)).status).toBe("agent_failed");
  });

  test("stop right after the agent is spawned kills the fresh process", async () => {
    const ctx = await setup();
    let stopping: Promise<void> | undefined;
    const orch = restart(ctx, {
      launch: (cmd, logPath, exitPath, cwd) => {
        const pid = ctx.deps.launch(cmd, logPath, exitPath, cwd);
        // le pid n'est pas encore enregistré quand l'utilisateur clique « Arrêter »
        stopping = orch.stop("premier-texte-a-verifier");
        return pid;
      },
    });
    await orch.reconcile();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await stopping;
    expect(ctx.launched).toHaveLength(1);
    expect(ctx.stopped).toEqual([4242]); // tué une seule fois, avec le pid né pendant l'arrêt
    expect(ctx.alive.size).toBe(0);
    expect(runOf(ctx, run.slug).status).toBe("agent_failed");
    expect((await storedRun(ctx, run.slug)).status).toBe("agent_failed");
    await orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("agent_failed");
  });

  test("retryDeposit deposits only that run while the queue is paused", async () => {
    const ctx = await setup();
    const b = await launchText(ctx, "B1", "Texte beta");
    const z = await launchText(ctx, "Z1", "Texte zeta");
    const a = await launchText(ctx, "A1", "Texte alpha");
    await finishAll(ctx, [b, z, a]);
    ctx.depositOutcome = () => {
      const call = ctx.deposits.length;
      if (call === 1) return { status: "deposit_error", message: "boom" }; // beta
      if (call === 2) return { status: "deposit_refused", message: "429", stopQueue: true }; // zeta : la file se suspend
      return { status: "deposited", depotId: "dead0005" };
    };
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    // L'ordre de départ suit la fin des audits : les rôles se lisent dans les dépôts enregistrés, pas dans l'ordre de lancement.
    const [failedSlug, refusedSlug] = ctx.deposits.map((d) => d.run.slug) as [string, string];
    expect(ctx.deposits).toHaveLength(2);
    const waitingSlug = [b, z, a].map((run) => run.slug).find((slug) => slug !== failedSlug && slug !== refusedSlug)!;
    expect(ctx.orch.snapshot().queuePaused).toBe(true);
    expect(runOf(ctx, waitingSlug).status).toBe("deposit_queued");

    await ctx.orch.retryDeposit(failedSlug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits.map((d) => d.run.slug)).toEqual([failedSlug, refusedSlug, failedSlug]);
    expect(runOf(ctx, failedSlug).status).toBe("deposited");
    expect(runOf(ctx, waitingSlug).status).toBe("deposit_queued"); // reste en attente
    expect(runOf(ctx, refusedSlug).status).toBe("deposit_refused");
    expect(ctx.orch.snapshot().queuePaused).toBe(true);

    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(3); // toujours suspendue

    await ctx.orch.resumeQueue();
    await ctx.orch.whenIdle();
    expect(ctx.deposits.map((d) => d.run.slug).at(-1)).toBe(waitingSlug);
  });

  test("retryDeposit goes ahead of the waiting queue", async () => {
    const ctx = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let x: RunRecord | undefined;
    const orch = restart(ctx, {
      deposit: async (r, verification, opts) => {
        ctx.deposits.push({ run: r, verification, replayed: opts.replayed });
        if (r.slug === x?.slug) await gate; // x occupe la file le temps du test
        const firstForB = ctx.deposits.filter((d) => d.run.slug === r.slug).length === 1 && r.textId === "B1";
        return firstForB ? { status: "deposit_error", message: "boom" } : { status: "deposited", depotId: "id" + ctx.deposits.length + "00000" };
      },
    });
    await orch.reconcile();
    const b = await launchText(ctx, "B1", "Texte beta");
    await finishAll(ctx, [b]);
    await orch.tick();
    await orch.whenIdle();
    expect(runOf(ctx, b.slug).status).toBe("deposit_error");

    x = await launchText(ctx, "X1", "Texte xi");
    await finishAll(ctx, [x]);
    await orch.tick();
    await waitFor(() => ctx.deposits.length === 2); // x est en cours de dépôt
    const a = await launchText(ctx, "A1", "Texte alpha");
    await finishAll(ctx, [a]);
    await orch.tick();
    expect(runOf(ctx, a.slug).status).toBe("deposit_queued"); // attend derrière x

    await orch.retryDeposit(b.slug);
    release();
    await orch.whenIdle();
    expect(ctx.deposits.map((d) => d.run.slug)).toEqual([b.slug, x.slug, b.slug, a.slug]);
  });

  test("a second reconcile is refused and touches nothing", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "depositing", depositInFlight: true, depositAttempts: 1, verificationHash: await hashOf(ctx, run.slug) });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fresh = restart(ctx, {
      deposit: async (r, verification, opts) => {
        ctx.deposits.push({ run: r, verification, replayed: opts.replayed });
        await gate;
        return { status: "needs_check", message: "déjà déposé" };
      },
    });
    await fresh.reconcile();
    await waitFor(() => ctx.deposits.length === 1);
    expect(runOf(ctx, run.slug).status).toBe("depositing");
    await fresh.reconcile(); // relu depuis le disque, il remettrait le run en file et dépose une seconde fois
    expect(runOf(ctx, run.slug).status).toBe("depositing");
    release();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(runOf(ctx, run.slug).status).toBe("needs_check");
  });
});


describe("final wave: deposit gate (I2, I3)", () => {
  const depotPath = (ctx: Ctx) => join(ctx.root, "DEPOT.md");
  const verificationPath = (ctx: Ctx, slug: string) => join(ctx.root, "articles", slug, "VERIFICATION.md");

  /** Mène un run jusqu'à un premier dépôt refusé par le site (deposit_error). */
  async function failedDeposit(ctx: Ctx) {
    ctx.depositOutcome = () => ({ status: "deposit_error", message: "HTTP 400" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("deposit_error");
    expect(ctx.deposits).toHaveLength(1);
    return run;
  }

  test("a VERIFICATION.md edited after the audit goes back to auditing and is never posted", async () => {
    const ctx = await setup();
    const run = await failedDeposit(ctx);
    await writeFile(verificationPath(ctx, run.slug), "Texte retouché \u2014 avec un tiret cadratin\n");
    ctx.depositOutcome = () => ({ status: "deposited", depotId: "abcd1234" });

    await ctx.orch.retryDeposit(run.slug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1); // aucun nouvel envoi
    expect(runOf(ctx, run.slug).status).toBe("auditing");

    ctx.auditResults.push(failed);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.audits).toHaveLength(2);
    expect(runOf(ctx, run.slug).status).toBe("audit_failed");
    expect(ctx.deposits).toHaveLength(1);
  });

  test("an edited VERIFICATION.md that passes the new audit is posted with its new text", async () => {
    const ctx = await setup();
    const run = await failedDeposit(ctx);
    await writeFile(verificationPath(ctx, run.slug), "Texte corrigé\n");
    ctx.depositOutcome = () => ({ status: "deposited", depotId: "abcd1234" });
    await ctx.orch.retryDeposit(run.slug);
    await ctx.orch.whenIdle();
    await ctx.orch.tick(); // nouvel audit (vert par défaut) puis dépôt
    await ctx.orch.whenIdle();
    expect(ctx.audits).toHaveLength(2);
    expect(ctx.deposits).toHaveLength(2);
    expect(ctx.deposits[1].verification).toBe("Texte corrigé\n");
    expect(runOf(ctx, run.slug).status).toBe("deposited");
  });

  test("a DEPOT.md row that is no longer done blocks the deposit and sends the run back to auditing", async () => {
    const ctx = await setup();
    const run = await failedDeposit(ctx);
    await writeFile(depotPath(ctx), (await depotText(ctx)).replace("| NA | done |", "| NA | todo |"));
    await ctx.orch.retryDeposit(run.slug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);
    expect(runOf(ctx, run.slug).status).toBe("auditing");
    ctx.auditResults.push(green);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    // l'audit rejoué voit une ligne à todo : refus, jamais de dépôt
    expect(runOf(ctx, run.slug).status).toBe("audit_failed");
    expect(ctx.deposits).toHaveLength(1);
  });

  test("an item without a quote waits for the human at once, without replaying the audit", async () => {
    const ctx = await setup({ auditRetries: 3, auditRetryDelayMs: 10 * MINUTE });
    ctx.auditResults.push(noQuote, noQuote);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const t0 = ctx.clock;
    await ctx.orch.tick();
    const waiting = runOf(ctx, run.slug);
    expect(waiting.status).toBe("audit_incomplete");
    expect(waiting.nextAuditAt).toBeUndefined();
    expect(waiting.lastAudit?.warnings).toEqual(["Item 6 : aucun extrait entre « ... » sur la premiere ligne."]);
    ctx.clock = t0 + 60 * MINUTE;
    await ctx.orch.tick();
    expect(ctx.audits).toHaveLength(1);
    expect(ctx.deposits).toHaveLength(0);
  });

  test("an article page answering 404 waits for the human at once, without replaying the audit", async () => {
    const ctx = await setup({ auditRetries: 3, auditRetryDelayMs: 10 * MINUTE });
    ctx.auditResults.push(pageGone, pageGone);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const t0 = ctx.clock;
    await ctx.orch.tick();
    const waiting = runOf(ctx, run.slug);
    expect(waiting.status).toBe("audit_incomplete");
    expect(waiting.nextAuditAt).toBeUndefined();
    ctx.clock = t0 + 60 * MINUTE;
    await ctx.orch.tick();
    expect(ctx.audits).toHaveLength(1);
    expect(ctx.deposits).toHaveLength(0);
  });

  test("a run saved without an audit hash is re-audited rather than posted", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "deposit_queued", exitPath: run.exitPath });
    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(0);
    expect(runOf(ctx, run.slug).status).toBe("auditing");
  });

  test("deposit anyway deposits the audited text, not a later edit", async () => {
    const ctx = await setup({ auditRetries: 0, auditRetryDelayMs: 1 });
    ctx.auditResults.push(incomplete);
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("audit_incomplete");
    await writeFile(verificationPath(ctx, run.slug), "Modifié après l'audit\n");
    await ctx.orch.depositAnyway(run.slug);
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(0);
    expect(runOf(ctx, run.slug).status).toBe("auditing");
  });

  test("launch refuses a folder that already has a DEPOT.md row, even without a directory", async () => {
    const ctx = await setup();
    const folder = "articles/premier-texte-a-verifier/";
    await writeFile(
      depotPath(ctx),
      appendDepotRow(await depotText(ctx), { title: "Ancien", folder, date: "01-01-2026", depotId: "d43c2a89", status: "done" }),
    );
    const before = await depotText(ctx);
    ctx.nextDraw = drawResponse("T1", "Premier texte à vérifier");
    const drawn = (await ctx.orch.draw()) as { id: string };
    await expect(ctx.orch.launch(drawn.id, AGENT)).rejects.toThrow(LaunchError);
    await expect(ctx.orch.launch(drawn.id, AGENT)).rejects.toThrow(/DEPOT\.md/);
    expect(await depotText(ctx)).toBe(before);
    expect(existsSync(join(ctx.root, "articles", "premier-texte-a-verifier"))).toBe(false);
    expect(ctx.launched).toHaveLength(0);
  });
});

describe("final wave: relaunch prompt (I5)", () => {
  async function failedAgent(ctx: Ctx) {
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run, 1);
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("agent_failed");
    expect(runOf(ctx, run.slug).lastAudit).toBeUndefined();
    return run;
  }

  test("relaunch from agent_failed adds the confirmation sentence when NOTES.md exists", async () => {
    const ctx = await setup();
    const run = await failedAgent(ctx);
    await writeFile(join(ctx.root, "articles", run.slug, "NOTES.md"), "notes\n");
    await ctx.orch.relaunch(run.slug);
    const prompt = ctx.launched[1].cmd[2];
    expect(prompt).toContain("NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger.");
    expect(prompt).not.toContain("Le dernier audit a échoué");
  });

  test("relaunch adds the confirmation sentence when only VERIFICATION.md exists", async () => {
    const ctx = await setup();
    const run = await failedAgent(ctx);
    await writeFile(join(ctx.root, "articles", run.slug, "VERIFICATION.md"), "v\n");
    await ctx.orch.relaunch(run.slug);
    expect(ctx.launched[1].cmd[2]).toContain("je confirme que tu peux les reprendre");
  });

  test("relaunch with no existing deliverable sends the bare prompt", async () => {
    const ctx = await setup();
    const run = await failedAgent(ctx);
    await ctx.orch.relaunch(run.slug);
    expect(ctx.launched[1].cmd[2]).toBe(buildPrompt(run.slug));
    expect(ctx.launched[1].cmd[2]).not.toContain("je confirme");
  });
});

describe("final wave: deposit outcomes (M2, M3)", () => {
  test("an ambiguous outcome keeps depositInFlight true on disk and in memory", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "needs_check", message: "HTTP 502" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug)).toMatchObject({ status: "needs_check", depositInFlight: true });
    expect(await storedRun(ctx, run.slug)).toMatchObject({ status: "needs_check", depositInFlight: true });
  });

  test("a definite refusal clears depositInFlight", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "deposit_error", message: "HTTP 400" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).depositInFlight).toBe(false);
  });

  test("a deposited outcome with a malformed depot id is needs_check and writes nothing", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "deposited", depotId: "ab|cd" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    const before = await depotText(ctx);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("needs_check");
    expect(runOf(ctx, run.slug).depositInFlight).toBe(true);
    expect(await depotText(ctx)).toBe(before);
  });
});

describe("depot id normalisation", () => {
  test("a numeric depot id is stored as a string and written to DEPOT.md", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "deposited", depotId: 12345678 as unknown as string });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("deposited");
    expect(runOf(ctx, run.slug).depotId).toBe("12345678");
    expect((await storedRun(ctx, run.slug)).depotId).toBe("12345678");
    const row = (await depotText(ctx)).split("\n").find((l) => l.includes(run.slug)) as string;
    expect(row).toContain("| 12345678 |");
    // un tick et un instantané ultérieurs ne lèvent pas
    await ctx.orch.refreshPublished();
    await ctx.orch.tick();
    expect(ctx.orch.snapshot().mine.deposited).toBeGreaterThan(0);
  });
});

describe("final wave: journal (I4)", () => {
  test("the orchestrator logs draw, launch, audit, deposit, stop and relaunch without the jeton", async () => {
    const ctx = await setup();
    const lines: string[] = [];
    restart(ctx, { log: (line) => lines.push(line) });
    await ctx.orch.reconcile();
    ctx.depositOutcome = () => ({ status: "deposited", depotId: "abcd1234", httpStatus: 200 });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    const slug = run.slug;
    expect(lines).toContain("draw text=T1");
    expect(lines).toContain("launch slug=" + slug + " agent=" + AGENT + " text=T1");
    expect(lines).toContain("audit slug=" + slug + " verdict=green exit=0");
    expect(lines).toContain("deposit slug=" + slug + " status=deposited depot=abcd1234 http=200");

    const other = await launchText(ctx, "T2", "Second texte");
    await ctx.orch.stop(other.slug);
    expect(lines).toContain("stop slug=" + other.slug);
    await ctx.orch.relaunch(other.slug);
    expect(lines).toContain("relaunch slug=" + other.slug + " agent=" + AGENT);

    expect(lines.join("\n")).not.toContain("fake-signature");
  });

  test("a throwing log sink never breaks the orchestrator", async () => {
    const ctx = await setup();
    restart(ctx, {
      log: () => {
        throw new Error("disque plein");
      },
    });
    await ctx.orch.reconcile();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    expect(run.status).toBe("running");
  });
});

describe("final wave: typed errors (D2)", () => {
  test("unknown runs throw UnknownRunError with a French message", async () => {
    const ctx = await setup();
    for (const op of [
      () => ctx.orch.relaunch("ghost"),
      () => ctx.orch.stop("ghost"),
      () => ctx.orch.depositAnyway("ghost"),
      () => ctx.orch.retryDeposit("ghost"),
    ]) {
      const error = await op().catch((e) => e);
      expect(error).toBeInstanceOf(UnknownRunError);
      expect(error.message).toBe("run inconnu : ghost");
    }
  });

  test("refused transitions throw InvalidStateError with a French message", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    const errors = await Promise.all([
      ctx.orch.relaunch(run.slug).catch((e) => e),
      ctx.orch.depositAnyway(run.slug).catch((e) => e),
      ctx.orch.retryDeposit(run.slug).catch((e) => e),
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(InvalidStateError);
      expect(error.message).not.toMatch(/cannot|is not|unknown/);
      expect(error.message).toContain(run.slug);
    }
    await ctx.orch.stop(run.slug);
    const stopped = await ctx.orch.stop(run.slug).catch((e) => e);
    expect(stopped).toBeInstanceOf(InvalidStateError);
  });
});

describe("final wave: queue state survives a restart (D7)", () => {
  test("a queue paused by a refusal stays paused after a restart, and resume persists", async () => {
    const ctx = await setup();
    const first = await launchText(ctx, "A1", "Texte alpha");
    const second = await launchText(ctx, "B1", "Texte beta");
    ctx.depositOutcome = () => ({ status: "deposit_refused", message: "captcha refusé", stopQueue: true });
    await finishAll(ctx, [first, second]);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);

    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(fresh.snapshot().queuePaused).toBe(true);
    await fresh.tick();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(1); // la file reste suspendue

    ctx.depositOutcome = () => ({ status: "deposited", depotId: "feed0002" });
    await fresh.resumeQueue();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(2);

    const again = restart(ctx);
    await again.reconcile();
    expect(again.snapshot().queuePaused).toBe(false);
  });

  test("the 425 delay survives a restart", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => ({ status: "deposit_queued", message: "trop tôt", retryAfterS: 90 });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(ctx.deposits).toHaveLength(1);

    ctx.depositOutcome = () => ({ status: "deposited", depotId: "cafe0003" });
    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    ctx.clock += 30_000;
    await fresh.tick();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(1); // le délai du site court toujours

    ctx.clock += 61_000;
    await fresh.tick();
    await fresh.whenIdle();
    expect(ctx.deposits).toHaveLength(2);
  });

  test("an unreadable queue state file is ignored", async () => {
    const ctx = await setup();
    await mkdir(ctx.runsDir, { recursive: true });
    await writeFile(join(ctx.root, "queue.json"), "{pas du json");
    const fresh = restart(ctx);
    await fresh.reconcile();
    expect(fresh.snapshot().queuePaused).toBe(false);
  });
});

describe("final wave: in-flight flag survives a relaunch (M2)", () => {
  test("a run that may have posted keeps depositInFlight through gate, failed audit and relaunch", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    // file d'attente laissée par un serveur mort après un envoi possible, sans empreinte d'audit
    await saveRun(ctx.runsDir, { ...(await storedRun(ctx, run.slug)), status: "deposit_queued", depositInFlight: true, depositAttempts: 1 });
    const fresh = restart(ctx);
    await fresh.reconcile();
    await fresh.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe("auditing");
    expect(runOf(ctx, run.slug).depositInFlight).toBe(true);

    ctx.auditResults.push(failed);
    await fresh.tick();
    expect(runOf(ctx, run.slug).status).toBe("audit_failed");
    await fresh.relaunch(run.slug);
    expect(runOf(ctx, run.slug).depositInFlight).toBe(true);
    expect((await storedRun(ctx, run.slug)).depositInFlight).toBe(true);
    expect(ctx.deposits).toHaveLength(0);
  });
});

describe("site counters follow deposits and draws", () => {
  const latestSite = (ctx: Ctx) => {
    const snapshots = ctx.events.filter((e) => e.type === "snapshot") as Array<Extract<DeskEvent, { type: "snapshot" }>>;
    return snapshots.at(-1)!.snapshot.site;
  };

  async function depositOnce(ctx: Ctx) {
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    return run;
  }

  test("after a deposit the latest snapshot carries the counters the site now reports", async () => {
    const ctx = await setup();
    await ctx.orch.refreshPublished();
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 58, restants: 1323 });
    ctx.depositOutcome = () => {
      ctx.etat = { total: 1381, deposes: 59, restants: 1322 };
      return { status: "deposited", depotId: "abcd1234" };
    };
    const run = await depositOnce(ctx);
    expect(runOf(ctx, run.slug).status).toBe("deposited");
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 59, restants: 1322 });
    expect(ctx.orch.snapshot().site).toEqual({ total: 1381, deposes: 59, restants: 1322 });
  });

  test("a refused deposit refreshes the counters too", async () => {
    const ctx = await setup();
    ctx.depositOutcome = () => {
      ctx.etat = { total: 1381, deposes: 60, restants: 1321 };
      return { status: "deposit_error", message: "refusé" };
    };
    await depositOnce(ctx);
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 60, restants: 1321 });
  });

  test("after a draw the latest snapshot carries the counters the site now reports", async () => {
    const ctx = await setup();
    expect(ctx.orch.snapshot().site).toBeNull();
    ctx.etat = { total: 1381, deposes: 61, restants: 1320 };
    await ctx.orch.draw();
    await ctx.orch.whenIdle();
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 61, restants: 1320 });
  });

  test("two draws whose /api/etat answers arrive in reverse order keep the newer counters", async () => {
    const ctx = await setup();
    type Etat = { total: number; deposes: number; restants: number };
    const defer = () => {
      let resolve!: (value: Etat) => void;
      const promise = new Promise<Etat>((r) => (resolve = r));
      return { promise, resolve };
    };
    const first = defer();
    const second = defer();
    ctx.etatReplies = [first.promise, second.promise];
    await ctx.orch.draw();
    await ctx.orch.draw();
    second.resolve({ total: 1381, deposes: 62, restants: 1319 });
    first.resolve({ total: 1381, deposes: 61, restants: 1320 });
    await ctx.orch.whenIdle();
    expect(ctx.orch.snapshot().site).toEqual({ total: 1381, deposes: 62, restants: 1319 });
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 62, restants: 1319 });
  });

  test("a failing /api/etat keeps the previous counters", async () => {
    const ctx = await setup();
    await ctx.orch.refreshPublished();
    ctx.siteDown = true;
    await depositOnce(ctx);
    expect(ctx.orch.snapshot().site).toEqual({ total: 1381, deposes: 58, restants: 1323 });
    await ctx.orch.draw();
    await ctx.orch.whenIdle();
    expect(latestSite(ctx)).toEqual({ total: 1381, deposes: 58, restants: 1323 });
  });
});

describe("manual depot id", () => {
  /** Mène un run jusqu'à l'issue ambiguë demandée, sans rien écrire dans DEPOT.md. */
  async function ambiguousRun(ctx: Ctx, status: "needs_check" | "deposit_unclear", id = "T1", title = "Premier texte à vérifier") {
    ctx.depositOutcome = () => ({ status, message: "réponse ambiguë" });
    const run = await launchText(ctx, id, title);
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, run.slug).status).toBe(status);
    return run;
  }
  const depotIdOf = async (ctx: Ctx, run: RunRecord) => parseDepot(await depotText(ctx)).find((r) => r.folder === run.folder)?.depotId;

  for (const status of ["needs_check", "deposit_unclear"] as const) {
    test("a depot id typed by hand from " + status + " makes the run deposited and lands in DEPOT.md", async () => {
      const ctx = await setup();
      const lines: string[] = [];
      ctx.deps.log = (line) => lines.push(line);
      const run = await ambiguousRun(ctx, status);
      expect(runOf(ctx, run.slug)).toMatchObject({ depositInFlight: true, siteMessage: "réponse ambiguë" });
      ctx.nextDraw = drawResponse("T9", "Autre");
      await ctx.orch.recordDepotId(run.slug, "  Xy12Ab34  ");

      const after = runOf(ctx, run.slug);
      expect(after.status).toBe("deposited");
      expect(after.depotId).toBe("Xy12Ab34");
      expect(after.depositInFlight).toBe(false);
      expect(after.siteMessage).toBeUndefined();
      expect(after.history.at(-1)).toMatchObject({ status: "deposited", note: "numéro saisi à la main" });
      const stored = await storedRun(ctx, run.slug);
      expect(stored).toMatchObject({ status: "deposited", depotId: "Xy12Ab34", depositInFlight: false });
      expect(stored.siteMessage).toBeUndefined();
      expect(await depotIdOf(ctx, run)).toBe("Xy12Ab34");
      expect(lines.some((l) => l.startsWith("manual depot id slug=" + run.slug))).toBe(true);
      const row = ctx.orch.snapshot().rows.find((r) => r.folder === run.folder);
      expect(row?.depotId).toBe("Xy12Ab34");
    });
  }

  test("a run typed by hand moves to published when its article appears on the site", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "needs_check");
    await ctx.orch.recordDepotId(run.slug, "Xy12Ab34");
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug).status).toBe("deposited");
    ctx.published = [{ titre: run.title, url: run.url, date_publication: "2026-11-30", contributeur: "eRom" }];
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug).status).toBe("published");
    expect(ctx.orch.snapshot().rows.find((r) => r.folder === run.folder)?.published).toBe(true);
  });

  test("an invalid id is refused without touching the run or DEPOT.md", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "needs_check");
    const before = await depotText(ctx);
    for (const bad of ["abc", "ab cd", "ab|cd", "", "   ", "a".repeat(65), "été12345"]) {
      await expect(ctx.orch.recordDepotId(run.slug, bad)).rejects.toBeInstanceOf(InvalidInputError);
    }
    expect(runOf(ctx, run.slug).status).toBe("needs_check");
    expect(await depotText(ctx)).toBe(before);
  });

  test("a run that is not waiting for a number is refused, an unknown run is not found", async () => {
    const ctx = await setup();
    const deposited = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, deposited);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, deposited.slug).status).toBe("deposited");
    await expect(ctx.orch.recordDepotId(deposited.slug, "Xy12Ab34")).rejects.toBeInstanceOf(InvalidStateError);

    ctx.depositOutcome = () => ({ status: "deposit_error", message: "HTTP 400" });
    const failed = await launchText(ctx, "T2", "Second texte");
    await writeFile(failed.exitPath, "0\n");
    ctx.alive.delete(failed.pid as number);
    await writeFile(join(ctx.root, "articles", failed.slug, "VERIFICATION.md"), "v");
    await writeFile(join(ctx.root, "DEPOT.md"), (await depotText(ctx)).replace("| NA | todo |", "| NA | done |"));
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(runOf(ctx, failed.slug).status).toBe("deposit_error");
    await expect(ctx.orch.recordDepotId(failed.slug, "Xy12Ab34")).rejects.toBeInstanceOf(InvalidStateError);
    expect(runOf(ctx, failed.slug).status).toBe("deposit_error");

    await expect(ctx.orch.recordDepotId("ghost-run", "Xy12Ab34")).rejects.toBeInstanceOf(UnknownRunError);
  });

  test("a run whose deposit is still in progress is refused", async () => {
    const ctx = await setup();
    const attempts: Array<Promise<unknown>> = [];
    let slug = "";
    // Le journal est écrit alors que le dépôt n'a pas rendu la main : l'état est déjà needs_check, le verrou encore pris.
    ctx.deps.log = (line) => {
      if (line.startsWith("deposit slug=")) attempts.push(ctx.orch.recordDepotId(slug, "Xy12Ab34").then(() => "accepted", (e) => e));
    };
    ctx.depositOutcome = () => ({ status: "needs_check", message: "HTTP 502" });
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    slug = run.slug;
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    expect(attempts).toHaveLength(1);
    const outcome = await attempts[0];
    expect(outcome).toBeInstanceOf(InvalidStateError);
    expect(runOf(ctx, run.slug).status).toBe("needs_check");
  });
});

describe("publication exit from an ambiguous deposit", () => {
  async function ambiguousRun(ctx: Ctx, status: "needs_check" | "deposit_unclear" | "under_review", id = "T1", title = "Premier texte à vérifier") {
    ctx.depositOutcome = () => ({ status, message: "réponse ambiguë" });
    const run = await launchText(ctx, id, title);
    await finishAgent(ctx, run);
    await ctx.orch.tick();
    await ctx.orch.whenIdle();
    return run;
  }
  const publishedBy = (run: RunRecord, contributeur: string) => [
    { titre: run.title, url: run.url, date_publication: "2026-11-30", contributeur },
  ];

  for (const status of ["needs_check", "deposit_unclear", "under_review"] as const) {
    test(status + " published under our own pseudo becomes published and counts as deposited", async () => {
      const ctx = await setup();
      const run = await ambiguousRun(ctx, status);
      const before = await depotText(ctx);
      const baseline = ctx.orch.snapshot().mine;
      ctx.published = publishedBy(run, " " + CONFIG.pseudo + " ");
      await ctx.orch.refreshPublished();

      const after = runOf(ctx, run.slug);
      expect(after.status).toBe("published");
      expect(after.depositInFlight).toBe(false);
      expect(after.history.at(-1)).toMatchObject({ status: "published", note: "publié sous " + CONFIG.pseudo + " : le dépôt a bien eu lieu" });
      expect((await storedRun(ctx, run.slug)).status).toBe("published");
      // le numéro reste inconnu : rien n'est inventé dans DEPOT.md
      expect(await depotText(ctx)).toBe(before);
      const snap = ctx.orch.snapshot();
      expect(snap.rows.find((r) => r.folder === run.folder)).toMatchObject({ published: true, depotId: "NA" });
      expect(snap.mine).toEqual({ deposited: baseline.deposited + 1, published: baseline.published + 1 });
    });
  }

  test("an ambiguous deposit published by someone else is a conflict naming the contributor", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "needs_check");
    const baseline = ctx.orch.snapshot().mine;
    ctx.published = publishedBy(run, "Motokiyo");
    await ctx.orch.refreshPublished();
    const after = runOf(ctx, run.slug);
    expect(after.status).toBe("conflict");
    expect(after.siteMessage).toBe("publié par Motokiyo");
    expect(after.history.at(-1)?.note).toBe("publié par Motokiyo");
    expect(ctx.orch.snapshot().mine).toEqual(baseline);
  });

  test("an ambiguous deposit published under our pseudo in another case is published", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "needs_check");
    ctx.published = publishedBy(run, "erom");
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug).status).toBe("published");
  });

  test("an ambiguous deposit published with an empty or missing contributor stays unchanged", async () => {
    for (const contributor of ["", "   ", undefined]) {
      const ctx = await setup();
      const run = await ambiguousRun(ctx, "needs_check");
      const before = runOf(ctx, run.slug);
      ctx.published = [{ titre: run.title, url: run.url, date_publication: "2026-11-30", contributeur: contributor as unknown as string }];
      await ctx.orch.refreshPublished();
      expect(runOf(ctx, run.slug)).toEqual(before);
      expect(before).toMatchObject({ status: "needs_check", depositInFlight: true });
    }
  });

  test("a deposit under review published by someone else is a conflict, unpublished it stays under review", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "under_review");
    expect(runOf(ctx, run.slug)).toMatchObject({ status: "under_review", depositInFlight: true, siteMessage: "réponse ambiguë" });
    ctx.published = [{ titre: "Autre", url: "https://www.conspiracywatch.info/autre.html", date_publication: "2026-11-30", contributeur: CONFIG.pseudo }];
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug).status).toBe("under_review");
    ctx.published = publishedBy(run, "Motokiyo");
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug)).toMatchObject({ status: "conflict", siteMessage: "publié par Motokiyo" });
  });

  test("a deposit under review cannot take a typed number nor be resent", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "under_review");
    await expect(ctx.orch.recordDepotId(run.slug, "d43c2a89")).rejects.toThrow();
    await expect(ctx.orch.retryDeposit(run.slug)).rejects.toThrow();
    expect(runOf(ctx, run.slug).status).toBe("under_review");
  });

  test("an ambiguous deposit whose article is not published stays as it is", async () => {
    const ctx = await setup();
    const run = await ambiguousRun(ctx, "deposit_unclear");
    ctx.published = [{ titre: "Autre", url: "https://www.conspiracywatch.info/autre.html", date_publication: "2026-11-30", contributeur: CONFIG.pseudo }];
    await ctx.orch.refreshPublished();
    expect(runOf(ctx, run.slug)).toMatchObject({ status: "deposit_unclear", depositInFlight: true });
  });
});

describe("abandon", () => {
  const ABANDONABLE: RunStatus[] = ["agent_failed", "audit_failed", "audit_incomplete", "deposit_error", "deposit_refused", "conflict"];
  const NOT_ABANDONABLE: RunStatus[] = [
    "running",
    "auditing",
    "deposit_queued",
    "depositing",
    "awaiting_human",
    "needs_check",
    "deposit_unclear",
    "under_review",
    "deposited",
    "published",
  ];
  const HISTORIC_SLUG = "boston-les-theories-conspirationnistes-fleurissent";

  /** Pose un statut directement dans la mémoire de l'orchestrateur, sans passer par les transitions qui y mènent. */
  function forceStatus(ctx: Ctx, slug: string, status: RunStatus) {
    const runs = (ctx.orch as unknown as { runs: Map<string, RunRecord> }).runs;
    runs.set(slug, { ...(runs.get(slug) as RunRecord), status });
  }

  /** Un run dont l'agent a échoué, avec tous les fichiers qu'un abandon doit retrouver. */
  async function failedRun(ctx: Ctx, id = "T1", title = "Premier texte à vérifier") {
    const run = await launchText(ctx, id, title);
    await writeFile(run.logPath, "journal de l'agent\n");
    await finishAgent(ctx, run, 1);
    await ctx.orch.tick();
    expect(runOf(ctx, run.slug).status).toBe("agent_failed");
    const logs = join(ctx.root, "logs");
    await mkdir(logs, { recursive: true });
    const round = join(logs, "deposit-" + run.slug + "-2026-11-29T12-00-00-000Z.log");
    await writeFile(round, "round\n");
    return { run, round, logs };
  }

  test("abandoning a failed run trashes its traces, removes its DEPOT.md row and forgets it", async () => {
    const ctx = await setup();
    const lines: string[] = [];
    ctx.deps.log = (line) => lines.push(line);
    const { run, round, logs } = await failedRun(ctx);
    // Le journal de dépôt d'un autre run au nom voisin n'est pas à nous.
    const neighbour = join(logs, "deposit-" + run.slug + "-suite-2026-11-29T12-00-00-000Z.log");
    await writeFile(neighbour, "autre run\n");

    await ctx.orch.abandon(run.slug);

    expect(ctx.trashed).toHaveLength(1);
    expect(new Set(ctx.trashed[0])).toEqual(
      new Set([join(ctx.root, "articles", run.slug), join(ctx.runsDir, run.slug + ".json"), run.logPath, run.exitPath, round]),
    );
    expect(existsSync(neighbour)).toBe(true);
    expect(await depotText(ctx)).toBe(await FIXTURE_DEPOT);
    const snapshot = ctx.orch.snapshot();
    expect(snapshot.rows.some((r) => r.folder === run.folder)).toBe(false);
    expect(snapshot.running.some((r) => r.run.slug === run.slug)).toBe(false);
    expect(ctx.orch.progress(run.slug)).toEqual([]);
    expect(lines).toContain("abandon slug=" + run.slug + " text=T1");
    expect(ctx.events.at(-1)?.type).toBe("snapshot");
  });

  test("a path recorded outside articles/, runs/ and logs/ is never trashed", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    const outside = join(ctx.root, "elsewhere.log");
    await writeFile(outside, "fichier qui n'appartient pas au run\n");
    const runs = (ctx.orch as unknown as { runs: Map<string, RunRecord> }).runs;
    runs.set(run.slug, { ...(runs.get(run.slug) as RunRecord), logPath: outside });
    await ctx.orch.abandon(run.slug);
    expect(ctx.trashed[0]).not.toContain(outside);
    expect(existsSync(outside)).toBe(true);
  });

  test("paths that do not exist are skipped and nothing is trashed when there is nothing left", async () => {
    const ctx = await setup();
    const run = await launchText(ctx, "T1", "Premier texte à vérifier");
    await finishAgent(ctx, run, 1);
    await ctx.orch.tick();
    // Ni journal d'agent ni journaux de dépôt : seuls le dossier, le fichier du run et le code de sortie existent.
    await ctx.orch.abandon(run.slug);
    expect(new Set(ctx.trashed[0])).toEqual(
      new Set([join(ctx.root, "articles", run.slug), join(ctx.runsDir, run.slug + ".json"), run.exitPath]),
    );
  });

  for (const status of ABANDONABLE) {
    test("a run in " + status + " can be abandoned", async () => {
      const ctx = await setup();
      const run = await launchText(ctx, "T1", "Premier texte à vérifier");
      forceStatus(ctx, run.slug, status);
      await ctx.orch.abandon(run.slug);
      expect(ctx.orch.snapshot().rows.some((r) => r.run?.slug === run.slug)).toBe(false);
    });
  }

  for (const status of NOT_ABANDONABLE) {
    test("a run in " + status + " is refused and nothing is touched", async () => {
      const ctx = await setup();
      const run = await launchText(ctx, "T1", "Premier texte à vérifier");
      forceStatus(ctx, run.slug, status);
      const before = await depotText(ctx);
      const error = await ctx.orch.abandon(run.slug).catch((e) => e);
      expect(error).toBeInstanceOf(InvalidStateError);
      expect(error.message).toContain(status);
      expect(ctx.trashed).toEqual([]);
      expect(await depotText(ctx)).toBe(before);
      expect(existsSync(join(ctx.root, "abandoned.json"))).toBe(false);
      expect(runOf(ctx, run.slug)).toBeDefined();
    });
  }

  test("the buttons the client offers are exactly the statuses the orchestrator accepts", async () => {
    for (const status of Object.keys(STATUS_VIEW) as RunStatus[]) {
      const ctx = await setup();
      const run = await launchText(ctx, "T1", "Premier texte à vérifier");
      forceStatus(ctx, run.slug, status);
      const offered = rowActions(ctx.orch.snapshot().rows.find((r) => r.run?.slug === run.slug) as DeskRow).includes("abandon");
      const accepted = await ctx.orch.abandon(run.slug).then(
        () => true,
        (e) => (e instanceof InvalidStateError ? false : Promise.reject(e)),
      );
      expect(accepted).toBe(offered);
    }
  });

  test("unknown runs and rows without a run are not found", async () => {
    const ctx = await setup();
    for (const slug of ["ghost", HISTORIC_SLUG]) {
      const error = await ctx.orch.abandon(slug).catch((e) => e);
      expect(error).toBeInstanceOf(UnknownRunError);
    }
    expect(ctx.trashed).toEqual([]);
    expect(await depotText(ctx)).toBe(await FIXTURE_DEPOT);
  });

  test("the abandoned text is never drawn again, and a restart remembers it", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    await ctx.orch.abandon(run.slug);

    const urls: string[] = [];
    const recordingFetch = (async (input: any) => {
      if (String(input).includes("/api/tirage")) urls.push(decodeURIComponent(String(input)));
      return Response.json(drawResponse("Z9", "Autre"));
    }) as typeof fetch;
    ctx.deps.fetchImpl = recordingFetch;
    await ctx.orch.draw();
    expect(urls.at(-1)).toContain("sauf=T1");

    const reborn = restart(ctx, { fetchImpl: recordingFetch });
    await reborn.reconcile();
    await reborn.draw();
    const excluded = (urls.at(-1) as string).split("sauf=")[1].split(",");
    expect(excluded).toContain("T1");
  });

  test("an unreadable abandoned list is ignored at startup", async () => {
    const ctx = await setup();
    await writeFile(join(ctx.root, "abandoned.json"), "{pas du json");
    const reborn = restart(ctx);
    await expect(reborn.reconcile()).resolves.toBeUndefined();
  });

  test("a failing trash leaves the run and its DEPOT.md row, and a second attempt goes through", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    const before = await depotText(ctx);
    ctx.trashError = new Error("corbeille impossible (code 1) : boom");

    const error = await ctx.orch.abandon(run.slug).catch((e) => e);
    expect(error.message).toContain("boom");
    expect(runOf(ctx, run.slug).status).toBe("agent_failed");
    expect(await depotText(ctx)).toBe(before);
    expect(ctx.trashed).toEqual([]);

    ctx.trashError = null;
    await ctx.orch.abandon(run.slug);
    expect(ctx.orch.snapshot().rows.some((r) => r.run?.slug === run.slug)).toBe(false);
    expect(await depotText(ctx)).toBe(await FIXTURE_DEPOT);
  });

  test("a failed DEPOT.md write keeps the run so the gesture can be retried", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    const depotPath = join(ctx.root, "DEPOT.md");
    // Les fichiers sont déjà à la corbeille quand l'écriture de DEPOT.md échoue : DEPOT.md devient un dossier.
    ctx.deps.trash = async (paths) => {
      ctx.trashed.push(paths);
      await rename(depotPath, join(ctx.root, "DEPOT.md.saved"));
      await mkdir(depotPath);
    };
    const error = await ctx.orch.abandon(run.slug).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(runOf(ctx, run.slug)).toBeDefined();

    await rename(depotPath, join(ctx.root, "DEPOT.md.dir"));
    await rename(join(ctx.root, "DEPOT.md.saved"), depotPath);
    ctx.deps.trash = async () => {};
    await ctx.orch.abandon(run.slug);
    expect(await depotText(ctx)).toBe(await FIXTURE_DEPOT);
    expect(ctx.orch.snapshot().rows.some((r) => r.run?.slug === run.slug)).toBe(false);
  });

  test("a second abandon or a relaunch while the first one is running is refused", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    ctx.deps.trash = async (paths) => {
      await gate;
      ctx.trashed.push(paths);
    };
    const first = ctx.orch.abandon(run.slug);
    const second = await ctx.orch.abandon(run.slug).catch((e) => e);
    const relaunch = await ctx.orch.relaunch(run.slug).catch((e) => e);
    expect(second).toBeInstanceOf(InvalidStateError);
    expect(relaunch).toBeInstanceOf(InvalidStateError);
    release();
    await first;
    expect(ctx.trashed).toHaveLength(1);
    expect(ctx.launched).toHaveLength(1);
  });

  test("the pending delay of the abandoned run is dropped from the persisted queue state", async () => {
    const ctx = await setup();
    const { run } = await failedRun(ctx);
    (ctx.orch as unknown as { notBefore: Map<string, number> }).notBefore.set(run.slug, ctx.clock + MINUTE);
    await ctx.orch.abandon(run.slug);
    const state = JSON.parse(await readFile(join(ctx.root, "queue.json"), "utf8")) as { notBefore: Record<string, number> };
    expect(state.notBefore[run.slug]).toBeUndefined();
  });
});
