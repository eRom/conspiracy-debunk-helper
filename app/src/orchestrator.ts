import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { auditVerdict, type AuditResult } from "./audit.ts";
import {
  buildAgentCommand,
  buildPrompt,
  readExitCode,
  type AgentPreset,
  type isAlive as isAliveFn,
  type launchDetached as launchDetachedFn,
  type stopRun as stopRunFn,
} from "./agents.ts";
import { AGENT_PRESETS, CONFIG } from "./config.ts";
import {
  appendDepotRow,
  DEPOT_ID_PATTERN,
  formatDate,
  parseDepot,
  readDepot,
  removeDepotRow,
  setDepotId,
  updateDepot,
  type DepotRow,
} from "./depot.ts";
import type { DepositOutcome } from "./deposit.ts";
import { loadRuns, saveRun, setStatus, type RunRecord, type RunStatus } from "./runs.ts";
import {
  drawText,
  fetchPromptTemplate,
  fetchPublished,
  fetchSiteState,
  renderMission,
  type DrawnText,
} from "./site.ts";
import { slugify } from "./slug.ts";
import { parseStreamLine, type ProgressEvent } from "./stream.ts";

export type DeskRow = {
  title: string;
  folder: string;
  date: string;
  depotId: string;
  depotStatus: string;
  // Adresse de l'article sur Conspiracy Watch : celle du run, ou à défaut celle de MISSION.md (lignes historiques).
  url?: string;
  agentLabel: string;
  // Écart assumé au contrat de la tâche : sans ce champ, le « publié » d'une ligne historique serait illisible.
  published: boolean;
  run?: RunRecord;
};

export type DeskSnapshot = {
  site: { total: number; deposes: number; restants: number } | null;
  mine: { deposited: number; published: number };
  draw: DrawnText | { finished: true } | null;
  running: Array<{ run: RunRecord; lastEvent?: ProgressEvent }>;
  rows: DeskRow[];
  queuePaused: boolean;
  // Dépôts du jour (heure de Paris) plus runs qui en consommeront un : à la limite, plus de tirage ni de lancement.
  quota: { used: number; limit: number };
  agents: AgentPreset[];
};

export type DeskEvent =
  | { type: "snapshot"; snapshot: DeskSnapshot }
  | { type: "progress"; slug: string; event: ProgressEvent };

export type OrchestratorSettings = {
  auditRetries?: number;
  auditRetryDelayMs?: number;
  dailyDepositLimit?: number;
};

export type OrchestratorDeps = {
  root: string;
  runsDir: string;
  now: () => number;
  fetchImpl: typeof fetch;
  launch: typeof launchDetachedFn;
  isAlive: typeof isAliveFn;
  stop: typeof stopRunFn;
  audit: (slug: string) => Promise<AuditResult>;
  deposit: (
    run: RunRecord,
    verification: string,
    opts: { replayed: boolean; onHandoff?: () => void },
  ) => Promise<DepositOutcome>;
  emit: (e: DeskEvent) => void;
  // Journal d'exploitation (une ligne par événement) ; absent : aucun journal.
  log?: (line: string) => void;
  // Envoie ces chemins à la corbeille du système (jamais de suppression définitive) ; rejette si la corbeille échoue.
  trash: (paths: string[]) => Promise<void>;
  // Dossier des journaux de round de dépôt (`deposit-<slug>-*.log`) ; absent : ils ne sont pas touchés.
  logsDir?: string;
  // Fichier de l'état de la file (pause, délais du site) ; par défaut `queue.json` à côté de runsDir (CONFIG.dataDir).
  queueStatePath?: string;
  // Textes abandonnés, jamais retirés au tirage ; par défaut `abandoned.json` à côté de runsDir.
  abandonedPath?: string;
  // Agents des articles traités hors app (dossier -> id de préréglage ou nom libre) ; par défaut `attributions.json` à côté de runsDir.
  attributionsPath?: string;
  // Les valeurs par défaut viennent de CONFIG (gelé, jamais modifié) ; les tests les surchargent ici.
  settings?: OrchestratorSettings;
};

/** Lancement refusé : la raison est destinée à l'affichage. */
export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaunchError";
  }
}

/** Run inconnu de l'orchestrateur (le serveur répond 404). */
export class UnknownRunError extends Error {
  constructor(slug: string) {
    super("run inconnu : " + slug);
    this.name = "UnknownRunError";
  }
}

/** Entrée refusée (le serveur répond 400) ; le message est destiné à l'affichage. */
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}

/** Geste impossible dans l'état actuel du run (le serveur répond 409) ; le message est destiné à l'affichage. */
export class InvalidStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidStateError";
  }
}

// Statuts d'un run encore dans le circuit (bloc « En cours » de l'interface).
const ACTIVE_STATUSES: RunStatus[] = ["running", "auditing", "deposit_queued", "depositing", "awaiting_human"];
const RELAUNCHABLE: RunStatus[] = ["agent_failed", "audit_failed", "audit_incomplete"];
const DEPOSIT_RETRYABLE: RunStatus[] = ["deposit_error", "awaiting_human", "deposit_refused", "deposit_unclear"];
// Dépôt peut-être parti, numéro inconnu : seuls états où l'on peut saisir le numéro à la main.
const MAYBE_DEPOSITED: RunStatus[] = ["needs_check", "deposit_unclear"];
// États dont seule la publication de l'article tranche l'issue : ambigus, ou acceptés par le site pour relecture humaine.
const SETTLED_BY_PUBLICATION: RunStatus[] = [...MAYBE_DEPOSITED, "under_review"];
// Rien n'a pu atteindre le site depuis ces états : le dossier et les traces peuvent être effacés.
const ABANDONABLE: RunStatus[] = ["agent_failed", "audit_failed", "audit_incomplete", "deposit_error", "deposit_refused", "conflict"];
// Un POST accepté (ou peut-être accepté) par le site : le run a consommé un dépôt du quota, au moment de ce statut.
const QUOTA_CONSUMING: RunStatus[] = ["deposited", "under_review", "deposit_unclear", "needs_check", "published"];
// Runs qui consommeront un dépôt s'ils vont au bout : ils réservent leur place dans le quota.
const QUOTA_RESERVING: RunStatus[] = [...ACTIVE_STATUSES, "deposit_error", "deposit_refused"];
const PARIS_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" });
const MAX_EVENTS_PER_RUN = 1000;
const LOG_TAIL_LINES = 20;
const LOG_TAIL_BYTES = 65_536;
const DEFAULT_RETRY_AFTER_S = 5;
// Même règle que audit_verification.py (l. 108-111) pour retrouver l'adresse de l'article.
const MISSION_URL = /^Adresse\s*:\s*(https?:\/\/\S+)/m;

const isRealDepotId = (id: string) => id.trim() !== "" && id.trim().toUpperCase() !== "NA";
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const trimSlash = (folder: string) => folder.replace(/\/+$/, "");
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const slugOfFolder = (folder: string) => /^articles\/([^/]+)\/?$/.exec(folder)?.[1] ?? null;

/** Dernières lignes non vides d'un journal (fin du fichier seulement). */
async function logTail(path: string): Promise<string> {
  try {
    const { size } = await stat(path);
    const text = await Bun.file(path).slice(Math.max(0, size - LOG_TAIL_BYTES), size).text();
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .slice(-LOG_TAIL_LINES)
      .join("\n");
  } catch {
    return "";
  }
}

export class Orchestrator {
  private runs = new Map<string, RunRecord>();
  // Tirages de la session, lançables tant qu'ils n'ont pas été lancés.
  private drawn = new Map<string, DrawnText>();
  private currentDraw: DrawnText | { finished: true } | null = null;
  private site: { total: number; deposes: number; restants: number } | null = null;
  private publishedUrls = new Set<string>();
  // Contributeur de chaque adresse publiée (sans espaces autour), pour reconnaître nos propres dépôts.
  private publishers = new Map<string, string>();
  private depotRows: DepotRow[] = [];
  private missionUrls = new Map<string, string>();

  // Lecture incrémentale des journaux : l'offset vit en mémoire et repart de 0 après un redémarrage.
  private offsets = new Map<string, number>();
  private events = new Map<string, ProgressEvent[]>();

  private launching = new Set<string>();
  private abandoning = new Set<string>();
  // Ids des textes abandonnés : exclus du tirage pour toujours (persistés dans abandoned.json).
  private abandoned = new Set<string>();
  // Agent déclaré à la main pour un dossier sans run (clé : dossier sans slash final).
  private attributions = new Map<string, string>();
  private auditing = new Set<string>();
  private depositingNow = new Set<string>();
  private notBefore = new Map<string, number>();
  private paused = false;
  // Runs dont le dépôt a été relancé à la main : prioritaires, et seuls autorisés tant que la file est suspendue.
  private forced = new Set<string>();
  private reconciled = false;
  // Compteur de lancements par run : un tick lancé avant une relance ne doit pas conclure sur le nouvel agent.
  private generation = new Map<string, number>();
  private worker: Promise<void> | null = null;
  private ticking = false;

  // Chaînes de sérialisation : une seule écriture de DEPOT.md ou d'un run à la fois dans ce process.
  private depotChain: Promise<void> = Promise.resolve();
  private saveChain: Promise<void> = Promise.resolve();
  private queueChain: Promise<void> = Promise.resolve();
  private abandonedChain: Promise<void> = Promise.resolve();
  // Relectures des compteurs du site en cours : lancées sans attente, suivies pour que whenIdle() puisse les attendre.
  private readonly siteRefreshes = new Set<Promise<void>>();
  // Ordre des lectures de /api/etat : une lecture lente et plus ancienne ne doit pas écraser une lecture plus récente.
  private siteReadSeq = 0;
  private siteAppliedSeq = 0;

  constructor(private readonly deps: OrchestratorDeps) {}

  private get dailyDepositLimit() {
    return this.deps.settings?.dailyDepositLimit ?? CONFIG.dailyDepositLimit;
  }

  /** Quota du jour : runs passés par un statut de dépôt accepté aujourd'hui (Paris), plus runs encore en route vers un dépôt. */
  private dailyQuota(): { used: number; limit: number } {
    const today = PARIS_DAY.format(this.deps.now());
    let used = 0;
    for (const run of this.runs.values()) {
      const consumedAt = run.history.find((h) => QUOTA_CONSUMING.includes(h.status))?.at;
      if (consumedAt !== undefined ? PARIS_DAY.format(consumedAt) === today : QUOTA_RESERVING.includes(run.status)) used++;
    }
    return { used, limit: this.dailyDepositLimit };
  }

  private assertQuotaLeft(): void {
    const { used, limit } = this.dailyQuota();
    if (used >= limit) throw new LaunchError("quota du jour atteint (" + used + "/" + limit + " dépôts), reprise demain");
  }

  private get auditRetries() {
    return this.deps.settings?.auditRetries ?? CONFIG.auditRetries;
  }

  private get auditRetryDelayMs() {
    return this.deps.settings?.auditRetryDelayMs ?? CONFIG.auditRetryDelayMs;
  }

  /** Une ligne du journal ; un puits défaillant ne casse jamais le circuit. */
  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch (e) {
      console.error("journal failed: " + errorMessage(e));
    }
  }

  // ---------------------------------------------------------------- tirage

  async draw(): Promise<DrawnText | { finished: true }> {
    this.assertQuotaLeft();
    const exclude = [...new Set([...[...this.runs.values()].map((r) => r.textId), ...this.drawn.keys(), ...this.abandoned])];
    const result = await drawText(exclude, this.deps.fetchImpl, this.deps.now);
    this.log("finished" in result ? "draw finished" : "draw text=" + result.id);
    if (!("finished" in result)) this.drawn.set(result.id, result);
    this.currentDraw = result;
    this.emitSnapshot();
    this.refreshSiteSoon();
    return result;
  }

  // ---------------------------------------------------------------- lancement

  async launch(textId: string, agentId: string): Promise<RunRecord> {
    const text = this.drawn.get(textId);
    if (!text) throw new LaunchError("ce texte n'a pas été tiré dans cette session");
    this.assertQuotaLeft();
    const preset = AGENT_PRESETS[agentId];
    if (!preset) throw new LaunchError("agent inconnu : " + agentId);
    const slug = slugify(text.titre);
    if (slug === "") throw new LaunchError("le titre ne donne aucun nom de dossier exploitable");
    const folder = "articles/" + slug + "/";
    // Une ligne déjà présente (dossier supprimé, ancien dépôt) ferait lire l'ancien statut par la porte de dépôt.
    await this.refreshDepot().catch(() => {});
    if (this.rowFor(folder)) throw new LaunchError("DEPOT.md contient déjà une ligne pour " + folder);

    // Rien n'est écrit tant que le modèle du site n'est pas rendu : pas de copie de secours.
    let mission: string;
    try {
      mission = renderMission(await fetchPromptTemplate(this.deps.fetchImpl), text);
    } catch (e) {
      throw new LaunchError("modèle de prompt du site indisponible : " + errorMessage(e));
    }

    const articlesDir = join(this.deps.root, "articles");
    const dir = join(articlesDir, slug);
    await mkdir(articlesDir, { recursive: true });
    try {
      await mkdir(dir); // non récursif : le verrou exclusif du lancement
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw new LaunchError("le dossier articles/" + slug + "/ existe déjà");
      }
      throw new LaunchError("création du dossier impossible : " + errorMessage(e));
    }

    try {
      await writeFile(join(dir, "MISSION.md"), mission, "utf8");
      await this.writeDepot((md) => {
        // Relu sous la file d'écriture : un autre lancement a pu ajouter la ligne depuis le contrôle ci-dessus.
        if (parseDepot(md).some((row) => trimSlash(row.folder) === trimSlash(folder))) {
          throw new LaunchError("DEPOT.md contient déjà une ligne pour " + folder);
        }
        return appendDepotRow(md, {
          title: text.titre,
          folder,
          date: formatDate(new Date(this.deps.now())),
          depotId: "NA",
          status: "todo",
        });
      });
    } catch (e) {
      // Aucune ligne n'a été ajoutée : on rend le verrou pour ne pas bloquer ce texte.
      await unlink(join(dir, "MISSION.md")).catch(() => {});
      await rmdir(dir).catch(() => {});
      if (e instanceof LaunchError) throw e;
      throw new LaunchError("préparation du dossier impossible : " + errorMessage(e));
    }
    await this.refreshDepot().catch(() => {});

    const now = this.deps.now();
    const run: RunRecord = {
      slug,
      folder,
      textId: text.id,
      jeton: text.jeton,
      drawnAt: text.drawnAt,
      title: text.titre,
      url: text.url,
      date: text.date,
      agentId,
      delaiMinS: text.delaiMinS,
      logPath: join(this.deps.runsDir, slug + ".log"),
      exitPath: join(this.deps.runsDir, slug + ".exit"),
      startedAt: now,
      status: "running",
      auditAttempts: 0,
      depositAttempts: 0,
      history: [{ at: now, status: "running" }],
    };
    // Un code de sortie resté d'un ancien essai ferait croire à une fin immédiate.
    await unlink(run.exitPath).catch(() => {});
    this.runs.set(slug, run);
    this.launching.add(slug); // synchrone avec runs.set : aucun tick ne voit le run sans ce verrou
    this.drawn.delete(textId);
    if (this.currentDraw && "id" in this.currentDraw && this.currentDraw.id === textId) this.currentDraw = null;

    this.log("launch slug=" + slug + " agent=" + agentId + " text=" + text.id);
    try {
      await this.startAgent(run, buildAgentCommand(preset, buildPrompt(slug)));
    } finally {
      this.launching.delete(slug);
    }
    return this.runs.get(slug) as RunRecord;
  }

  /**
   * Enregistre le run sans pid, lance l'agent détaché, puis enregistre le pid.
   * L'appelant tient le verrou `launching` (posé de façon synchrone avant tout await) pendant toute la durée.
   */
  private async startAgent(run: RunRecord, cmd: string[]): Promise<void> {
    const { slug } = run;
    this.generation.set(slug, (this.generation.get(slug) ?? 0) + 1);
    this.offsets.delete(slug);
    this.events.delete(slug);
    await this.persist(slug);
    this.emitSnapshot();
    // Un stop() pendant la préparation a déjà marqué le run : rien ne doit partir.
    if (this.runs.get(slug)?.status !== "running") return;
    let pid: number;
    try {
      pid = this.deps.launch(cmd, run.logPath, run.exitPath, this.deps.root);
    } catch (e) {
      const reason = "lancement impossible : " + errorMessage(e);
      await this.mutate(slug, ["running"], (r) => ({ ...setStatus(r, "agent_failed", reason, this.deps.now()), endedAt: this.deps.now() }));
      throw new LaunchError(reason);
    }
    // Statut changé entre-temps (stop() pendant le lancement) : le processus tout juste né est tué, jamais orphelin.
    const saved = await this.mutate(slug, ["running"], (r) => ({ ...r, pid }));
    if (!saved) this.deps.stop(pid);
  }

  async relaunch(slug: string): Promise<RunRecord> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (!RELAUNCHABLE.includes(run.status)) {
      throw new InvalidStateError("le run " + slug + " ne peut pas être relancé depuis le statut « " + run.status + " »");
    }
    if (this.launching.has(slug)) throw new InvalidStateError("le run " + slug + " est déjà en cours de lancement");
    if (this.abandoning.has(slug)) throw new InvalidStateError("le run " + slug + " est en cours d'abandon");
    const preset = AGENT_PRESETS[run.agentId];
    if (!preset) throw new LaunchError("agent inconnu : " + run.agentId);
    // Des livrables déjà présents : la skill demanderait une confirmation qu'un agent sans terminal ne peut pas donner.
    const articleDir = join(this.deps.root, "articles", slug);
    const resuming = existsSync(join(articleDir, "NOTES.md")) || existsSync(join(articleDir, "VERIFICATION.md"));
    const cmd = buildAgentCommand(preset, buildPrompt(slug, run.lastAudit?.output, resuming), run.sessionId);
    const now = this.deps.now();
    // Verrou posé avant le premier await : ni un tick, ni un second relaunch ne s'intercalent.
    this.launching.add(slug);
    try {
      // L'ancien code de sortie part AVANT le passage à running, sinon un tick le lirait comme la fin du nouvel agent.
      await unlink(run.exitPath).catch(() => {});
      const next = await this.mutate(slug, RELAUNCHABLE, (r) => ({
        ...setStatus(r, "running", "relance", now),
        pid: undefined,
        endedAt: undefined,
        startedAt: now,
        auditAttempts: 0,
        nextAuditAt: undefined,
        depositAttempts: 0,
        // depositInFlight reste tel quel : un POST a peut-être déjà eu lieu avec ce jeton, le prochain dépôt doit être un rejeu.
      }));
      if (!next) throw new InvalidStateError("le run " + slug + " a changé d'état pendant la relance");
      this.log("relaunch slug=" + slug + " agent=" + run.agentId);
      await this.startAgent(next, cmd);
    } finally {
      this.launching.delete(slug);
    }
    return this.runs.get(slug) as RunRecord;
  }

  async stop(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (run.status !== "running") throw new InvalidStateError("le run " + slug + " n'est pas en cours d'exécution");
    // Pendant un lancement le pid peut ne pas exister encore : startAgent tue alors le processus dès sa naissance.
    if (run.pid !== undefined) this.deps.stop(run.pid);
    const now = this.deps.now();
    await this.mutate(slug, ["running"], (r) => ({ ...setStatus(r, "agent_failed", "arrêté", now), endedAt: now }));
    this.log("stop slug=" + slug);
  }

  /**
   * Efface toute trace d'un article qui ne pourra jamais être vérifié (paywall, par exemple) : le texte n'est plus tiré,
   * le dossier et les journaux partent à la corbeille, la ligne DEPOT.md disparaît. L'ordre permet de réessayer
   * après un échec en cours de route : l'exclusion d'abord, les fichiers ensuite, la ligne et la mémoire en dernier.
   */
  async abandon(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (!ABANDONABLE.includes(run.status)) {
      throw new InvalidStateError("le run " + slug + " ne peut pas être abandonné depuis le statut « " + run.status + " »");
    }
    if (this.launching.has(slug) || this.depositingNow.has(slug) || this.auditing.has(slug) || this.abandoning.has(slug)) {
      throw new InvalidStateError("le run " + slug + " est occupé (lancement, audit, dépôt ou abandon en cours)");
    }
    this.abandoning.add(slug); // synchrone avec les contrôles ci-dessus : un second abandon ou une relance sont refusés
    try {
      await this.rememberAbandoned(run.textId);
      await this.saveChain; // un enregistrement du run encore en vol ne doit pas recréer son fichier après la corbeille
      const paths = await this.abandonPaths(run);
      if (paths.length > 0) await this.deps.trash(paths);
      await this.writeDepot((md) => removeDepotRow(md, run.folder));
      this.forget(run);
      if (this.notBefore.delete(slug)) await this.saveQueueState();
      this.log("abandon slug=" + slug + " text=" + run.textId);
      this.emitSnapshot();
    } finally {
      this.abandoning.delete(slug);
    }
  }

  /** Chemins existants à mettre à la corbeille : dossier de l'article, fichier du run, journaux de l'agent et des dépôts. */
  private async abandonPaths(run: RunRecord): Promise<string[]> {
    const { slug } = run;
    const candidates = [join(this.deps.root, "articles", slug), join(this.deps.runsDir, slug + ".json"), run.logPath, run.exitPath];
    if (this.deps.logsDir) {
      // Horodatage ISO sans « : » ni « . » : le motif ne confond pas `mon-slug` avec `mon-slug-suite`.
      const roundLog = new RegExp("^deposit-" + slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z\\.log$");
      try {
        for (const name of await readdir(this.deps.logsDir)) if (roundLog.test(name)) candidates.push(join(this.deps.logsDir, name));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    // Garde-fou : un fichier de run copié ou altéré ne doit jamais envoyer à la corbeille un fichier hors du projet.
    const allowedDirs = [join(this.deps.root, "articles"), this.deps.runsDir, ...(this.deps.logsDir ? [this.deps.logsDir] : [])].map(
      (dir) => resolve(dir) + sep,
    );
    const inside = (path: string) => allowedDirs.some((dir) => resolve(path).startsWith(dir));
    const existing: string[] = [];
    for (const path of new Set(candidates.filter(inside))) {
      try {
        await lstat(path);
        existing.push(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    return existing;
  }

  /** Oublie un run abandonné : mémoire, tirage en cours et ligne DEPOT.md déjà retirée du fichier. */
  private forget(run: RunRecord): void {
    const { slug } = run;
    this.runs.delete(slug);
    this.events.delete(slug);
    this.offsets.delete(slug);
    this.generation.delete(slug);
    this.forced.delete(slug);
    this.drawn.delete(run.textId);
    if (this.currentDraw && "id" in this.currentDraw && this.currentDraw.id === run.textId) this.currentDraw = null;
    this.depotRows = this.depotRows.filter((row) => trimSlash(row.folder) !== trimSlash(run.folder));
    this.missionUrls.delete(trimSlash(run.folder));
  }

  // ---------------------------------------------------------------- dépôt

  async depositAnyway(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (run.status !== "audit_incomplete") throw new InvalidStateError("le run " + slug + " n'est pas en audit incomplet");
    if (this.abandoning.has(slug)) throw new InvalidStateError("le run " + slug + " est en cours d'abandon");
    // Le texte déposé reste celui du dernier audit (verificationHash) : une retouche ultérieure repasse par l'audit.
    await this.mutate(slug, ["audit_incomplete"], (r) =>
      setStatus(r, "deposit_queued", "dépôt demandé malgré l'audit incomplet", this.deps.now()),
    );
    this.log("deposit-anyway slug=" + slug);
    this.pump();
  }

  async retryDeposit(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (!DEPOSIT_RETRYABLE.includes(run.status)) {
      throw new InvalidStateError("le dépôt du run " + slug + " ne peut pas être relancé depuis le statut « " + run.status + " »");
    }
    if (this.depositingNow.has(slug)) throw new InvalidStateError("le dépôt de " + slug + " est déjà en cours");
    if (this.abandoning.has(slug)) throw new InvalidStateError("le run " + slug + " est en cours d'abandon");
    // Un 202 ou une main demandée en plein envoi peuvent avoir laissé partir la requête : le rejeu le sait.
    const mayHavePosted = run.status === "deposit_unclear" || run.depositInFlight === true;
    if (this.notBefore.delete(slug)) await this.saveQueueState();
    // Ce run passe en tête, même file suspendue ; seul resumeQueue() relance les autres.
    this.forced.add(slug);
    const queued = await this.mutate(slug, DEPOSIT_RETRYABLE, (r) => ({
      ...setStatus(r, "deposit_queued", "nouvel essai de dépôt", this.deps.now()),
      depositInFlight: mayHavePosted ? true : undefined,
    }));
    if (!queued) this.forced.delete(slug);
    else this.log("retry-deposit slug=" + slug);
    this.pump();
  }

  /** Saisie à la main du numéro d'un dépôt resté ambigu : le run passe à « déposé », DEPOT.md reçoit le numéro. */
  async recordDepotId(slug: string, depotId: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) throw new UnknownRunError(slug);
    if (!MAYBE_DEPOSITED.includes(run.status)) {
      throw new InvalidStateError("le numéro du run " + slug + " ne peut pas être saisi depuis le statut « " + run.status + " »");
    }
    if (this.depositingNow.has(slug)) throw new InvalidStateError("le dépôt de " + slug + " est en cours");
    const id = depotId.trim();
    if (!DEPOT_ID_PATTERN.test(id)) throw new InvalidInputError("numéro de dépôt invalide : 4 à 64 lettres ou chiffres");
    const done = await this.mutate(slug, MAYBE_DEPOSITED, (r) => ({
      ...setStatus(r, "deposited", "numéro saisi à la main", this.deps.now()),
      depotId: id,
      depositInFlight: false,
      siteMessage: undefined,
    }));
    if (!done) throw new InvalidStateError("le run " + slug + " a changé d'état pendant la saisie");
    if (this.notBefore.delete(slug)) await this.saveQueueState();
    this.log("manual depot id slug=" + slug + " depot=" + id);
    await this.writeDepotId(done, id);
    this.emitSnapshot();
  }

  async resumeQueue(): Promise<void> {
    this.paused = false;
    await this.saveQueueState();
    this.log("queue resumed");
    this.emitSnapshot();
    this.pump();
  }

  /** La pause et les délais du site survivent à un redémarrage : une file suspendue par un 403 ou un 429 le reste. */
  private get queueStatePath(): string {
    return this.deps.queueStatePath ?? join(dirname(this.deps.runsDir), "queue.json");
  }

  private async loadQueueState(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.queueStatePath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log("queue state unreadable: " + errorMessage(e));
      return;
    }
    try {
      const state = JSON.parse(raw) as { paused?: unknown; notBefore?: Record<string, unknown> };
      this.paused = state.paused === true;
      for (const [slug, at] of Object.entries(state.notBefore ?? {})) {
        if (typeof at === "number" && Number.isFinite(at)) this.notBefore.set(slug, at);
      }
    } catch (e) {
      this.log("queue state ignored: " + errorMessage(e));
    }
  }

  private get attributionsPath(): string {
    return this.deps.attributionsPath ?? join(dirname(this.deps.runsDir), "attributions.json");
  }

  /** Lit { "agents": { "articles/<slug>/": "Opus" } } ; un fichier absent ou illisible laisse « inconnu ». */
  private async loadAttributions(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.attributionsPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log("attributions unreadable: " + errorMessage(e));
      return;
    }
    try {
      const agents = (JSON.parse(raw) as { agents?: unknown }).agents;
      const entries = agents && typeof agents === "object" ? Object.entries(agents as Record<string, unknown>) : [];
      this.attributions = new Map(
        entries.filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "").map(([folder, agent]) => [trimSlash(folder), agent]),
      );
    } catch (e) {
      this.log("attributions ignored: " + errorMessage(e));
    }
  }

  private get abandonedPath(): string {
    return this.deps.abandonedPath ?? join(dirname(this.deps.runsDir), "abandoned.json");
  }

  private async loadAbandoned(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.abandonedPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log("abandoned texts unreadable: " + errorMessage(e));
      return;
    }
    try {
      const ids = (JSON.parse(raw) as { textIds?: unknown }).textIds;
      this.abandoned = new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    } catch (e) {
      this.log("abandoned texts ignored: " + errorMessage(e));
    }
  }

  /** Ajoute le texte à la liste persistée (tmp + rename) ; contrairement à l'état de la file, un échec est levé : rien n'a encore été effacé. */
  private async rememberAbandoned(textId: string): Promise<void> {
    if (this.abandoned.has(textId)) return;
    const next = this.abandonedChain.then(async () => {
      const ids = [...this.abandoned, textId];
      const path = this.abandonedPath;
      const tmp = path + "." + process.pid + ".tmp";
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(tmp, JSON.stringify({ textIds: ids }));
        await rename(tmp, path);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
      this.abandoned = new Set(ids);
    });
    this.abandonedChain = next.catch(() => {});
    await next;
  }

  /** Enregistre la pause et les délais ; les écritures sont sérialisées et un échec est journalisé, jamais levé. */
  private saveQueueState(): Promise<void> {
    const next = this.queueChain.then(async () => {
      const path = this.queueStatePath;
      const tmp = path + "." + process.pid + ".tmp";
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(tmp, JSON.stringify({ paused: this.paused, notBefore: Object.fromEntries(this.notBefore) }));
        await rename(tmp, path);
      } catch (e) {
        console.error("queue state not saved: " + errorMessage(e));
        await unlink(tmp).catch(() => {});
      }
    });
    this.queueChain = next;
    return next;
  }

  /** Résolu quand le dépôt en cours (s'il y en a un) et les relectures des compteurs du site sont terminés. */
  async whenIdle(): Promise<void> {
    while (this.worker || this.siteRefreshes.size > 0) await (this.worker ?? Promise.all([...this.siteRefreshes]));
  }

  private pump(): void {
    if (this.worker || (this.paused && this.forced.size === 0)) return;
    this.worker = this.runQueue()
      .catch((e) => console.error("deposit queue failed: " + errorMessage(e)))
      .finally(() => {
        this.worker = null;
      });
  }

  private nextQueued(): RunRecord | undefined {
    const now = this.deps.now();
    return [...this.runs.values()]
      .filter(
        (r) =>
          r.status === "deposit_queued" &&
          (this.notBefore.get(r.slug) ?? 0) <= now &&
          // file suspendue : seuls les nouveaux essais demandés explicitement passent
          (!this.paused || this.forced.has(r.slug)),
      )
      .sort(
        (a, b) =>
          Number(this.forced.has(b.slug)) - Number(this.forced.has(a.slug)) ||
          (a.history.at(-1)?.at ?? 0) - (b.history.at(-1)?.at ?? 0),
      )[0];
  }

  /** File unique : un dépôt à la fois, jusqu'à épuisement ou pause. */
  private async runQueue(): Promise<void> {
    for (;;) {
      const next = this.nextQueued();
      if (!next) return;
      this.depositingNow.add(next.slug);
      try {
        await this.depositOne(next.slug);
      } finally {
        this.depositingNow.delete(next.slug);
        this.forced.delete(next.slug);
      }
    }
  }

  private async depositOne(slug: string): Promise<void> {
    const queued = this.runs.get(slug);
    if (!queued || queued.status !== "deposit_queued") return;
    const replayed = queued.depositInFlight === true;

    let verification: string;
    try {
      verification = await Bun.file(join(this.deps.root, "articles", slug, "VERIFICATION.md")).text();
    } catch (e) {
      await this.mutate(slug, ["deposit_queued"], (r) =>
        setStatus(r, "deposit_error", "VERIFICATION.md illisible : " + errorMessage(e), this.deps.now()),
      );
      return;
    }

    // Porte de dépôt, revérifiée au moment de l'envoi : le texte et la ligne DEPOT.md doivent être ceux de l'audit.
    const gate = await this.depositGate(queued, verification);
    if (gate) {
      await this.mutate(slug, ["deposit_queued"], (r) => ({
        ...setStatus(r, "auditing", "audit à refaire avant le dépôt : " + gate, this.deps.now()),
        auditAttempts: 0,
        nextAuditAt: undefined,
      }));
      this.log("gate slug=" + slug + " reason=" + gate);
      return;
    }

    // Marqué « en vol » et enregistré AVANT l'appel : un crash ici déclenche un rejeu prudent au redémarrage.
    const run = await this.mutate(slug, ["deposit_queued"], (r) => ({
      ...setStatus(r, "depositing", replayed ? "rejeu du dépôt" : undefined, this.deps.now()),
      depositInFlight: true,
      depositAttempts: r.depositAttempts + 1,
    }));
    if (!run) return;

    let outcome: DepositOutcome;
    try {
      outcome = await this.deps.deposit(run, verification, {
        replayed,
        onHandoff: () => {
          void this.mutate(slug, ["depositing"], (r) =>
            setStatus(r, "awaiting_human", "main demandée à Romain", this.deps.now()),
          ).catch((e) => console.error("handoff state not saved: " + errorMessage(e)));
        },
      });
    } catch (e) {
      // depositRun absorbe les erreurs de Phi lui-même : une exception ici survient avant tout envoi.
      outcome = { status: "deposit_error", message: errorMessage(e) };
    }
    // Un faux ou un appelant peut rendre le numéro sous forme de nombre : on le ramène à une chaîne avant toute vérification.
    if (outcome.depotId != null) outcome = { ...outcome, depotId: String(outcome.depotId) };
    if (outcome.status === "deposited" && !(outcome.depotId && DEPOT_ID_PATTERN.test(outcome.depotId))) {
      outcome = { ...outcome, status: "needs_check", depotId: undefined, message: "réponse 200 sans numéro de dépôt exploitable" };
    }

    if (outcome.status === "deposit_queued") {
      this.notBefore.set(slug, this.deps.now() + (outcome.retryAfterS ?? DEFAULT_RETRY_AFTER_S) * 1000);
    } else {
      this.notBefore.delete(slug);
    }
    if (outcome.stopQueue) this.paused = true;
    await this.saveQueueState();

    // Une réponse ambiguë ou un 202 laissent peut-être partir le dépôt : le drapeau reste levé, un nouvel essai le saura.
    const maybePosted = outcome.status === "needs_check" || outcome.status === "deposit_unclear" || outcome.status === "under_review";
    const done = await this.mutate(slug, ["depositing", "awaiting_human"], (r) => ({
      ...setStatus(r, outcome.status, outcome.message, this.deps.now()),
      depositInFlight: maybePosted,
      depotId: outcome.depotId ?? r.depotId,
      siteMessage: outcome.message,
    }));
    this.log(
      "deposit slug=" + slug + " status=" + outcome.status + " depot=" + (outcome.depotId ?? "-") + " http=" + (outcome.httpStatus ?? "-"),
    );
    if (done && outcome.status === "deposited" && outcome.depotId) {
      await this.writeDepotId(done, outcome.depotId);
    }
    this.emitSnapshot();
    this.refreshSiteSoon();
  }

  /** Raison pour laquelle le dépôt ne doit pas partir (texte retouché, ligne DEPOT.md plus à « done »), null s'il peut partir. */
  private async depositGate(run: RunRecord, verification: string): Promise<string | null> {
    if (run.verificationHash !== sha256(verification)) return "VERIFICATION.md modifié depuis l'audit";
    try {
      await this.refreshDepot();
    } catch (e) {
      return "DEPOT.md illisible : " + errorMessage(e);
    }
    const status = this.rowFor(run.folder)?.status;
    if (status !== "done") return "ligne DEPOT.md à « " + (status ?? "absente") + " » au lieu de « done »";
    return null;
  }

  /** Écrit le numéro dans DEPOT.md ; un échec est noté sur le run, le tick réessaiera. */
  private async writeDepotId(run: RunRecord, depotId: string): Promise<void> {
    const folder = this.rowFor(run.folder)?.folder ?? run.folder;
    try {
      await this.writeDepot((md) => setDepotId(md, folder, depotId));
      await this.refreshDepot();
    } catch (e) {
      await this.mutate(run.slug, null, (r) => ({ ...r, siteMessage: "numéro non écrit dans DEPOT.md : " + errorMessage(e) }));
    }
  }

  // ---------------------------------------------------------------- tick

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.refreshDepot().catch((e) => console.error("tick: DEPOT.md unreadable: " + errorMessage(e)));
      await Promise.all(
        [...this.runs.keys()].map((slug) =>
          this.stepRun(slug).catch((e) => console.error("tick: run " + slug + " failed: " + errorMessage(e))),
        ),
      );
      await this.repairDepotIds().catch((e) => console.error("tick: depot id repair failed: " + errorMessage(e)));
      this.pump();
    } finally {
      this.ticking = false;
    }
  }

  private async stepRun(slug: string): Promise<void> {
    if (this.launching.has(slug)) return;
    if (this.runs.get(slug)?.status === "running") await this.followAgent(slug);
    if (this.runs.get(slug)?.status === "auditing") await this.auditStep(slug);
  }

  private async followAgent(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run) return;
    const generation = this.generation.get(slug);
    const superseded = () => this.launching.has(slug) || this.generation.get(slug) !== generation;
    await this.readLog(run, false);
    // Vivant d'abord, code ensuite : le shell écrit le code avant de mourir, l'ordre inverse raterait ce cas.
    const alive = this.deps.isAlive(run.pid);
    const code = await readExitCode(run.exitPath);
    if (code === null && alive) return;
    if (superseded()) return;
    await this.readLog(run, true);
    if (superseded()) return;

    const now = this.deps.now();
    if (code === null) {
      await this.mutate(slug, ["running"], (r) => ({
        ...setStatus(r, "agent_failed", "processus disparu sans code de sortie", now),
        endedAt: now,
      }));
    } else if (code === 0) {
      await this.mutate(slug, ["running"], (r) => ({ ...setStatus(r, "auditing", "agent terminé", now), endedAt: now }));
    } else {
      const tail = await logTail(run.logPath);
      if (superseded()) return;
      await this.mutate(slug, ["running"], (r) => ({
        ...setStatus(r, "agent_failed", "code de sortie " + code + (tail ? "\n" + tail : ""), now),
        endedAt: now,
      }));
    }
  }

  /** Lit les lignes complètes ajoutées au journal depuis le dernier offset. */
  private async readLog(run: RunRecord, final: boolean): Promise<void> {
    const kind = AGENT_PRESETS[run.agentId]?.kind;
    if (!kind) return;
    let size: number;
    try {
      size = (await stat(run.logPath)).size;
    } catch {
      return; // pas encore de journal
    }
    let offset = this.offsets.get(run.slug) ?? 0;
    if (size < offset) offset = 0; // journal tronqué par une relance
    if (size === offset) return;
    const bytes = new Uint8Array(await Bun.file(run.logPath).slice(offset, size).arrayBuffer());
    // Hors fin d'agent, seules les lignes complètes sont lues ; à la fin, une dernière ligne sans saut de ligne l'est aussi.
    const end = final ? bytes.length : bytes.lastIndexOf(10) + 1;
    if (end === 0) return;
    this.offsets.set(run.slug, offset + end);

    const list = this.events.get(run.slug) ?? [];
    this.events.set(run.slug, list);
    let sessionId: string | undefined;
    for (const line of new TextDecoder().decode(bytes.subarray(0, end)).split("\n")) {
      if (line.trim() === "") continue;
      for (const event of parseStreamLine(kind, line)) {
        list.push(event);
        if (list.length > MAX_EVENTS_PER_RUN) list.shift();
        if (event.kind === "session" && event.sessionId) sessionId = event.sessionId;
        this.safeEmit({ type: "progress", slug: run.slug, event });
      }
    }
    if (sessionId && sessionId !== this.runs.get(run.slug)?.sessionId) {
      await this.mutate(run.slug, null, (r) => ({ ...r, sessionId }));
    } else {
      this.emitSnapshot();
    }
  }

  /** Rejoue l'audit d'un run en attente ; au plus un audit par run à la fois. */
  private async auditStep(slug: string): Promise<void> {
    const run = this.runs.get(slug);
    if (!run || run.status !== "auditing" || this.auditing.has(slug)) return;
    if (run.nextAuditAt !== undefined && this.deps.now() < run.nextAuditAt) return;
    this.auditing.add(slug);
    try {
      // Empreinte prise AVANT l'audit : si le texte change pendant l'audit, le dépôt le verra et rejouera l'audit.
      const auditedHash = await this.hashVerification(slug);
      let result: AuditResult;
      try {
        result = await this.deps.audit(slug);
      } catch (e) {
        const message = "audit impossible à lancer : " + errorMessage(e);
        result = { exitCode: -1, output: message, errors: [message], warnings: [], quoteCheckSkipped: false };
      }
      await this.refreshDepot().catch(() => {});
      const depotStatus = this.rowFor(run.folder)?.status;
      const rawVerdict = auditVerdict(result, depotStatus);
      // Un audit vert sans texte lisible ne peut pas être rattaché à une empreinte : jamais de dépôt.
      const unreadable = rawVerdict === "green" && auditedHash === null;
      const verdict = unreadable ? "failed" : rawVerdict;
      const now = this.deps.now();
      this.log("audit slug=" + slug + " verdict=" + verdict + " exit=" + result.exitCode);

      if (verdict === "green") {
        await this.mutate(slug, ["auditing"], (r) => ({
          ...setStatus(r, "deposit_queued", "audit vert", now),
          lastAudit: result,
          verificationHash: auditedHash ?? undefined,
          nextAuditAt: undefined,
        }));
        this.pump();
      } else if (verdict === "failed") {
        const reason = unreadable
          ? "VERIFICATION.md illisible après l'audit"
          : result.exitCode !== 0
            ? "audit en échec (code " + result.exitCode + ")"
            : "ligne DEPOT.md à « " + (depotStatus ?? "absente") + " » au lieu de « done »";
        await this.mutate(slug, ["auditing"], (r) => ({
          ...setStatus(r, "audit_failed", reason, now),
          lastAudit: result,
          nextAuditAt: undefined,
        }));
      } else {
        const attempts = run.auditAttempts + 1;
        // Rejouer ne sert que si la page n'a pas pu être lue ; un item sans citation donnerait le même avertissement à chaque rejeu.
        const retryable = result.quoteCheckRetryable === true;
        if (!retryable || attempts > this.auditRetries) {
          const note = retryable
            ? "contrôle des citations sauté après " + this.auditRetries + " rejeux"
            : "contrôle des citations incomplet, rien à rejouer";
          await this.mutate(slug, ["auditing"], (r) => ({
            ...setStatus(r, "audit_incomplete", note, now),
            lastAudit: result,
            verificationHash: auditedHash ?? undefined,
            auditAttempts: attempts,
            nextAuditAt: undefined,
          }));
        } else {
          await this.mutate(slug, ["auditing"], (r) => ({
            ...setStatus(r, "auditing", "audit incomplet, rejeu " + attempts + "/" + this.auditRetries, now),
            lastAudit: result,
            verificationHash: auditedHash ?? undefined,
            auditAttempts: attempts,
            nextAuditAt: now + this.auditRetryDelayMs,
          }));
        }
      }
    } finally {
      this.auditing.delete(slug);
    }
  }

  private async hashVerification(slug: string): Promise<string | null> {
    try {
      return sha256(await Bun.file(join(this.deps.root, "articles", slug, "VERIFICATION.md")).text());
    } catch {
      return null;
    }
  }

  /** Un dépôt réussi dont l'écriture dans DEPOT.md a échoué : le numéro est rejoué. */
  private async repairDepotIds(): Promise<void> {
    for (const run of this.runs.values()) {
      if (run.status !== "deposited" && run.status !== "published") continue;
      if (!run.depotId || !isRealDepotId(run.depotId)) continue;
      const row = this.rowFor(run.folder);
      if (row && !isRealDepotId(row.depotId)) await this.writeDepotId(run, run.depotId);
    }
  }

  // ---------------------------------------------------------------- reprise

  /** Une seule fois par instance : un second appel remplacerait l'état mémoire en plein vol. */
  async reconcile(): Promise<void> {
    if (this.reconciled) return;
    this.reconciled = true;
    try {
      await this.doReconcile();
    } catch (e) {
      this.reconciled = false; // lecture impossible : on pourra réessayer
      throw e;
    }
  }

  private async doReconcile(): Promise<void> {
    this.runs = new Map(
      (await loadRuns(this.deps.runsDir, (file, reason) => this.log("run file skipped: " + file + " (" + reason + ")"))).map((r) => [r.slug, r]),
    );
    await this.loadQueueState();
    await this.loadAbandoned();
    await this.loadAttributions();
    await this.refreshDepot();
    const now = this.deps.now();
    for (const run of [...this.runs.values()]) {
      const { slug } = run;
      if (run.status === "running" && run.pid === undefined) {
        await this.mutate(slug, ["running"], (r) => ({
          ...setStatus(r, "agent_failed", "lancement interrompu", now),
          endedAt: now,
        }));
      } else if (run.status === "depositing" || (run.status === "deposit_queued" && run.depositInFlight)) {
        // La requête est peut-être partie : le rejeu se fait avec replayed: true (un 409 devient « à vérifier »).
        await this.mutate(slug, ["depositing", "deposit_queued"], (r) => ({
          ...setStatus(r, "deposit_queued", "reprise après redémarrage", now),
          depositInFlight: true,
        }));
      } else if (run.status === "auditing") {
        await this.auditStep(slug);
      }
      // running avec pid : le tick le suit ; awaiting_human : laissé tel quel (« Relancer le dépôt »).
    }
    this.pump();
    this.emitSnapshot();
  }

  // ---------------------------------------------------------------- site

  /**
   * Un dépôt resté ambigu dont l'article est publié : sous notre pseudo il a bien eu lieu (numéro inconnu, DEPOT.md garde NA),
   * sous un autre nom quelqu'un nous a devancés. Contributeur absent ou vide : on ne sait pas, le run reste à clarifier.
   */
  private async settleByPublication(run: RunRecord): Promise<void> {
    const publisher = (this.publishers.get(run.url) ?? "").trim();
    if (!publisher) return;
    const mine = publisher.toLowerCase() === CONFIG.pseudo.toLowerCase();
    const note = mine ? "publié sous " + CONFIG.pseudo + " : le dépôt a bien eu lieu" : "publié par " + publisher;
    const done = await this.mutate(run.slug, SETTLED_BY_PUBLICATION, (r) => ({
      ...setStatus(r, mine ? "published" : "conflict", note, this.deps.now()),
      depositInFlight: false,
      siteMessage: mine ? undefined : note,
    }));
    if (done) this.log("published exit slug=" + run.slug + " status=" + done.status + " contributor=" + (publisher || "-"));
  }

  /** Relit l'état du site et les publications ; ne lève jamais à cause du site. */
  async refreshPublished(): Promise<void> {
    await this.readSite();
    try {
      const items = await fetchPublished(this.deps.fetchImpl);
      this.publishedUrls = new Set(items.map((i) => i.url));
      this.publishers = new Map(items.map((i) => [i.url, String(i.contributeur ?? "").trim()]));
    } catch {
      // on garde la dernière liste connue
    }
    try {
      await this.refreshDepot();
      for (const run of [...this.runs.values()]) {
        if (run.status === "deposited" && run.depotId && isRealDepotId(run.depotId) && this.publishedUrls.has(run.url)) {
          await this.mutate(run.slug, ["deposited"], (r) => setStatus(r, "published", undefined, this.deps.now()));
        } else if (SETTLED_BY_PUBLICATION.includes(run.status) && !this.depositingNow.has(run.slug) && this.publishedUrls.has(run.url)) {
          await this.settleByPublication(run);
        }
      }
    } catch (e) {
      console.error("refreshPublished: " + errorMessage(e));
    }
    this.emitSnapshot();
  }

  /**
   * Une lecture de /api/etat : le résultat n'est retenu que si aucune lecture lancée plus tard n'a déjà été retenue.
   * Ne lève jamais ; en cas d'échec la dernière valeur connue reste. Rend vrai si le résultat a été retenu.
   */
  private async readSite(): Promise<boolean> {
    const seq = ++this.siteReadSeq;
    try {
      const site = await fetchSiteState(this.deps.fetchImpl);
      if (seq < this.siteAppliedSeq) return false;
      this.siteAppliedSeq = seq;
      this.site = site;
      return true;
    } catch {
      return false;
    }
  }

  /** Relit les compteurs du site sans attendre ni lever ; en cas d'échec, la dernière valeur connue reste affichée. */
  private refreshSiteSoon(): void {
    const refresh: Promise<void> = this.readSite()
      .then((applied) => {
        if (applied) this.emitSnapshot();
      })
      .finally(() => {
        this.siteRefreshes.delete(refresh);
      });
    this.siteRefreshes.add(refresh);
  }

  // ---------------------------------------------------------------- lecture

  snapshot(): DeskSnapshot {
    const runsByFolder = new Map([...this.runs.values()].map((r) => [trimSlash(r.folder), r]));
    const rows: DeskRow[] = this.depotRows.map((row) => {
      const run = runsByFolder.get(trimSlash(row.folder));
      const url = run?.url ?? this.missionUrls.get(trimSlash(row.folder));
      // Un run « publié » compte même sans numéro connu (publication constatée sous notre pseudo, DEPOT.md à NA).
      const published =
        run?.status === "published" || (isRealDepotId(row.depotId) && url !== undefined && this.publishedUrls.has(url));
      return {
        title: row.title,
        folder: row.folder,
        date: row.date,
        depotId: row.depotId,
        depotStatus: row.status,
        ...(url !== undefined ? { url } : {}),
        agentLabel: agentLabelOf(run?.agentId ?? this.attributions.get(trimSlash(row.folder))),
        published,
        ...(run ? { run } : {}),
      };
    });
    const running = [...this.runs.values()]
      .filter((r) => ACTIVE_STATUSES.includes(r.status))
      .map((run) => {
        const list = this.events.get(run.slug) ?? [];
        const lastEvent = [...list].reverse().find((e) => e.kind !== "session") ?? list.at(-1);
        return lastEvent ? { run, lastEvent } : { run };
      });
    return {
      site: this.site,
      mine: {
        deposited: rows.filter((r) => isRealDepotId(r.depotId) || r.run?.status === "published").length,
        published: rows.filter((r) => r.published).length,
      },
      draw: this.currentDraw,
      running,
      rows,
      queuePaused: this.paused,
      quota: this.dailyQuota(),
      agents: Object.values(AGENT_PRESETS),
    };
  }

  progress(slug: string): ProgressEvent[] {
    return [...(this.events.get(slug) ?? [])];
  }

  /** Chemin de VERIFICATION.md pour un run ou une ligne historique connus, null sinon (ou fichier absent). */
  verificationPath(slug: string): string | null {
    const known = this.runs.has(slug) || this.depotRows.some((row) => slugOfFolder(row.folder) === slug);
    if (!known) return null;
    const path = join(this.deps.root, "articles", slug, "VERIFICATION.md");
    return existsSync(path) ? path : null;
  }

  // ---------------------------------------------------------------- interne

  private rowFor(folder: string): DepotRow | undefined {
    return this.depotRows.find((row) => trimSlash(row.folder) === trimSlash(folder));
  }

  /** Relit DEPOT.md, et l'adresse de MISSION.md des lignes qui n'ont pas de run. */
  private async refreshDepot(): Promise<void> {
    this.depotRows = parseDepot(await readDepot(this.deps.root));
    const withRun = new Set([...this.runs.values()].map((r) => trimSlash(r.folder)));
    for (const row of this.depotRows) {
      const key = trimSlash(row.folder);
      const slug = slugOfFolder(row.folder);
      if (!slug || withRun.has(key) || this.missionUrls.has(key)) continue;
      try {
        const mission = await Bun.file(join(this.deps.root, "articles", slug, "MISSION.md")).text();
        const url = MISSION_URL.exec(mission)?.[1];
        if (url) this.missionUrls.set(key, url);
      } catch {
        // pas de MISSION.md lisible : la ligne ne pourra pas être rapprochée des publications
      }
    }
  }

  /** Toute écriture de DEPOT.md passe par cette file : deux lecture-modification-écriture ne se chevauchent pas. */
  private writeDepot(mutate: (md: string) => string): Promise<void> {
    const next = this.depotChain.then(() => updateDepot(this.deps.root, mutate));
    this.depotChain = next.catch(() => {});
    return next;
  }

  /** Applique fn à l'état le plus récent (synchrone), puis enregistre. Rend null si le statut attendu a changé. */
  private async mutate(
    slug: string,
    expect: RunStatus[] | null,
    fn: (run: RunRecord) => RunRecord,
  ): Promise<RunRecord | null> {
    const current = this.runs.get(slug);
    if (!current || (expect && !expect.includes(current.status))) return null;
    const next = fn(current);
    this.runs.set(slug, next);
    await this.persist(slug);
    this.emitSnapshot();
    return next;
  }

  /** Enregistre la version la plus récente du run ; les enregistrements sont sérialisés. */
  private persist(slug: string): Promise<void> {
    const next = this.saveChain.then(() => {
      const run = this.runs.get(slug);
      return run ? saveRun(this.deps.runsDir, run) : undefined;
    });
    this.saveChain = next.catch(() => {});
    return next;
  }

  private emitSnapshot(): void {
    this.safeEmit({ type: "snapshot", snapshot: this.snapshot() });
  }

  // Un abonné défaillant (connexion fermée) ne doit jamais casser l'orchestrateur.
  private safeEmit(event: DeskEvent): void {
    try {
      this.deps.emit(event);
    } catch (e) {
      console.error("emit failed: " + errorMessage(e));
    }
  }
}

/** Étiquette affichée d'un agent : celle du préréglage, sinon la valeur telle quelle, « inconnu » à défaut. */
function agentLabelOf(agent: string | undefined): string {
  if (agent === undefined) return "inconnu";
  return AGENT_PRESETS[agent]?.label ?? agent;
}
