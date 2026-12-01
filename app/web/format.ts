import type { AgentPreset } from "../src/agents.ts";
import type { DeskRow, DeskSnapshot } from "../src/orchestrator.ts";
import type { RunRecord, RunStatus } from "../src/runs.ts";
import type { ProgressEvent } from "../src/stream.ts";

export type Tone = "green" | "yellow" | "red" | "neutral";
export type RowAction = "stop" | "relaunch" | "deposit-anyway" | "retry-deposit" | "depot-id" | "abandon" | "verification";

/** Libellé et couleur à sens fixe de chaque état d'un run (vert en cours, jaune en attente, rouge erreur). */
export const STATUS_VIEW: Record<RunStatus, { label: string; tone: Tone }> = {
  running: { label: "en cours", tone: "green" },
  auditing: { label: "audit…", tone: "green" },
  deposit_queued: { label: "dépôt en file", tone: "yellow" },
  depositing: { label: "dépôt…", tone: "yellow" },
  awaiting_human: { label: "attend ta main", tone: "yellow" },
  audit_incomplete: { label: "audit incomplet", tone: "yellow" },
  needs_check: { label: "à vérifier", tone: "yellow" },
  deposit_unclear: { label: "dépôt à clarifier", tone: "yellow" },
  under_review: { label: "en relecture", tone: "yellow" },
  agent_failed: { label: "agent en échec", tone: "red" },
  audit_failed: { label: "audit KO", tone: "red" },
  deposit_refused: { label: "dépôt refusé", tone: "red" },
  deposit_error: { label: "dépôt en erreur", tone: "red" },
  conflict: { label: "grillé", tone: "red" },
  deposited: { label: "déposé", tone: "neutral" },
  published: { label: "publié", tone: "green" },
};

const MAX_DETAIL_LINES = 6;
const NUMBER = new Intl.NumberFormat("fr-FR");

/** « 0 déposé », « 1 déposé », « 2 déposés » : le singulier vaut pour 0 et 1. */
export function countLabel(n: number, singular: string, plural: string): string {
  return NUMBER.format(n) + " " + (n >= 2 ? plural : singular);
}

export function siteCounters(site: DeskSnapshot["site"]): string | null {
  if (!site) return null;
  return countLabel(site.restants, "restant", "restants") + " · " + countLabel(site.deposes, "déposé", "déposés");
}

export function mineCounters(mine: DeskSnapshot["mine"]): string {
  return "toi : " + countLabel(mine.deposited, "déposé", "déposés") + ", " + countLabel(mine.published, "publié", "publiés");
}

/** « aujourd'hui : 47/50 » : dépôts du jour et runs en route, sur la limite quotidienne du site. */
export function quotaCounter(quota: DeskSnapshot["quota"]): string {
  return "aujourd'hui : " + quota.used + "/" + quota.limit;
}

export const isRealDepotId = (id: string) => id.trim() !== "" && id.trim().toUpperCase() !== "NA";

export function slugOfFolder(folder: string): string | null {
  return /^articles\/([^/]+)\/?$/.exec(folder)?.[1] ?? null;
}

// Site Conspiracy Debunk : même valeur que CONFIG.siteBase, que le navigateur ne peut pas importer (config.ts dépend de node).
const DEBUNK_SITE = "https://conspiracydebunk.info";

/**
 * Page Conspiracy Debunk d'un texte de Conspiracy Watch, construite comme le site le fait (participer.js, fonction fiche) :
 * une notice devient /fiches/notice-<slug>/, un article /articles/<slug>/. Null pour une adresse hors Conspiracy Watch.
 */
export function debunkPageUrl(url: string): string | null {
  const m = /conspiracywatch\.info\/(notice\/)?([^/?#]+?)(?:\.html)?\/?(?:[?#].*)?$/.exec(url);
  if (!m) return null;
  return DEBUNK_SITE + (m[1] ? "/fiches/notice-" + m[2] + "/" : "/articles/" + m[2] + "/");
}

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** Nom court d'un préréglage : « Opus » pour un agent claude, « agy » pour agy. */
function presetName(preset: AgentPreset): string {
  if (preset.kind === "agy") return "agy";
  return capitalize(preset.model.split("-")[1] ?? preset.model);
}

/** Intitulé du choix d'agent : « Opus medium », « agy Neon high ». */
export function agentChoiceLabel(preset: AgentPreset): string {
  if (preset.kind === "agy") return "agy " + capitalize(preset.model.split("-").at(-1) ?? preset.model) + " " + preset.effort;
  return presetName(preset) + " " + preset.effort;
}

/** Nom court d'un agent à partir de l'id d'un préréglage ou de son étiquette ; sinon la valeur telle quelle (« inconnu »). */
export function agentName(agents: AgentPreset[], idOrLabel: string): string {
  const preset = agents.find((a) => a.id === idOrLabel) ?? agents.find((a) => a.label === idOrLabel);
  return preset ? presetName(preset) : idOrLabel;
}

export function rowAgent(row: DeskRow, agents: AgentPreset[]): string {
  return row.run ? agentName(agents, row.run.agentId) : agentName(agents, row.agentLabel);
}

/** État affiché d'une ligne de DEPOT.md, avec ou sans run dans l'app. */
export function rowState(row: DeskRow): { label: string; tone: Tone } {
  if (row.published) return STATUS_VIEW.published;
  if (row.run) return STATUS_VIEW[row.run.status];
  if (row.depotStatus === "done") {
    // Une ligne « done » sans numéro de dépôt : vérifiée côté dossier, mais rien n'est parti vers le site.
    return isRealDepotId(row.depotId) ? STATUS_VIEW.deposited : { label: "terminé, non déposé", tone: "yellow" };
  }
  if (row.depotStatus === "todo") return { label: "à lancer", tone: "neutral" };
  if (row.depotStatus === "in-progress") return { label: "en cours hors app", tone: "green" };
  return { label: row.depotStatus, tone: "neutral" };
}

const NO_VERIFICATION_YET: RunStatus[] = ["running", "agent_failed"];
// Rien n'a pu atteindre le site depuis ces états : ce sont ceux que le serveur laisse abandonner.
const ABANDONABLE: RunStatus[] = ["agent_failed", "audit_failed", "audit_incomplete", "deposit_error", "deposit_refused", "conflict"];

/** Actions proposées sur une ligne, selon l'état du run (les mêmes que celles que le serveur accepte). */
export function rowActions(row: DeskRow): RowAction[] {
  const actions: RowAction[] = [];
  const status = row.run?.status;
  if (status === "running") actions.push("stop");
  if (status === "agent_failed" || status === "audit_failed" || status === "audit_incomplete") actions.push("relaunch");
  if (status === "audit_incomplete") actions.push("deposit-anyway");
  if (status === "deposit_error" || status === "awaiting_human" || status === "deposit_refused" || status === "deposit_unclear") {
    actions.push("retry-deposit");
  }
  // Dépôt peut-être parti, numéro inconnu : le numéro se saisit à la main.
  if (status === "needs_check" || status === "deposit_unclear") actions.push("depot-id");
  if (status && ABANDONABLE.includes(status) && slugOfFolder(row.folder)) actions.push("abandon");
  const hasVerification = row.run ? !NO_VERIFICATION_YET.includes(row.run.status) : row.depotStatus === "done";
  if (slugOfFolder(row.folder) && hasVerification) actions.push("verification");
  return actions;
}

/** Durée écoulée : « 4 s », « 12 min », « 1 h 05 ». */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + " s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " min";
  return Math.floor(minutes / 60) + " h " + String(minutes % 60).padStart(2, "0");
}

const limitLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(0, MAX_DETAIL_LINES)
    .join("\n");

/** Explication d'un échec ou d'une attente (sortie de l'audit, message du site, note de l'état), ou null. */
export function detailText(run: RunRecord | undefined): string | null {
  if (!run) return null;
  const lastNote = run.history.at(-1)?.note;
  let text: string | undefined;
  switch (run.status) {
    case "audit_failed":
    case "audit_incomplete": {
      const audit = run.lastAudit;
      if (audit) text = audit.errors.length > 0 ? audit.errors.join("\n") : audit.warnings.length > 0 ? audit.warnings.join("\n") : audit.output;
      text ??= lastNote;
      break;
    }
    case "agent_failed":
      text = lastNote;
      break;
    case "deposit_error":
    case "deposit_refused":
    case "deposit_unclear":
    case "under_review":
    case "needs_check":
    case "conflict":
    case "awaiting_human":
      text = run.siteMessage ?? lastNote;
      break;
    default:
      return null;
  }
  const shown = text ? limitLines(text) : "";
  return shown === "" ? null : shown;
}

/** Les événements de session servent à la reprise, pas à la lecture. */
export function readableEvents(events: ProgressEvent[]): ProgressEvent[] {
  return events.filter((event) => event.kind !== "session");
}

/** Dernière étape lisible d'un run actif : l'événement en direct s'il est plus récent que l'instantané. */
export function lastStep(entry: DeskSnapshot["running"][number], live: ProgressEvent | undefined): ProgressEvent | null {
  const event = live ?? entry.lastEvent;
  return event && event.kind !== "session" ? event : null;
}

/** Ligne de méta du texte tiré : « 2015-03-25 · En bref · 178 mots ». */
export function drawMeta(draw: { date: string | null; rubrique: string; mots: number }): string {
  const rubrique = draw.rubrique.split(" / ")[0] ?? draw.rubrique;
  return [draw.date ?? "date non indiquée", rubrique, draw.mots + " mots"].join(" · ");
}
