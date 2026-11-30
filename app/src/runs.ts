import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AuditResult } from "./audit.ts";

export type RunStatus =
  | "running"
  | "agent_failed"
  | "auditing"
  | "audit_failed"
  | "audit_incomplete"
  | "deposit_queued"
  | "depositing"
  | "awaiting_human"
  | "deposited"
  | "conflict"
  | "needs_check"
  | "deposit_refused"
  | "deposit_unclear"
  | "under_review"
  | "deposit_error"
  | "published";

export type RunRecord = {
  slug: string;
  folder: string;
  textId: string;
  jeton: string;
  drawnAt: number;
  title: string;
  url: string;
  date: string | null;
  agentId: string;
  pid?: number;
  delaiMinS: number;
  sessionId?: string;
  logPath: string;
  exitPath: string;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  auditAttempts: number;
  nextAuditAt?: number;
  lastAudit?: AuditResult;
  // SHA-256 du VERIFICATION.md au moment du dernier audit : le dépôt ne part que si le texte est resté identique.
  verificationHash?: string;
  depositAttempts: number;
  depositInFlight?: boolean;
  depotId?: string;
  siteMessage?: string;
  history: Array<{ at: number; status: RunStatus; note?: string }>;
};

/**
 * Lit tous les <slug>.json du dossier ; un dossier absent donne une liste vide.
 * Un fichier illisible ou sans slug est écarté (signalé à `onSkip`) : il ne doit pas empêcher le démarrage.
 */
export async function loadRuns(
  dir: string,
  onSkip: (file: string, reason: string) => void = (file, reason) => console.error("run file skipped: " + file + " (" + reason + ")"),
): Promise<RunRecord[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const runs: RunRecord[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      const value = (await Bun.file(join(dir, name)).json()) as unknown;
      if (!value || typeof value !== "object" || typeof (value as { slug?: unknown }).slug !== "string") {
        onSkip(name, "not a run record");
        continue;
      }
      runs.push(value as RunRecord);
    } catch (err) {
      onSkip(name, err instanceof Error ? err.message : String(err));
    }
  }
  return runs;
}

/** Écriture atomique : fichier temporaire puis rename sur <slug>.json. */
export async function saveRun(dir: string, run: RunRecord): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${run.slug}.json`);
  const tmp = join(dir, `.${run.slug}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, JSON.stringify(run, null, 2));
  await rename(tmp, target);
}

/** Change le statut et l'ajoute à l'historique ; rend un nouvel enregistrement. */
export function setStatus(run: RunRecord, status: RunStatus, note?: string, at: number = Date.now()): RunRecord {
  const entry = note === undefined ? { at, status } : { at, status, note };
  return { ...run, status, history: [...run.history, entry] };
}
