import { CONFIG, childEnv } from "./config.ts";

export type AuditResult = {
  exitCode: number;
  output: string;
  errors: string[];
  warnings: string[];
  quoteCheckSkipped: boolean;
  // Contrôle sauté parce que la page de l'article n'a pas pu être lue : un nouvel audit peut le faire (absent des runs enregistrés avant le 29/11).
  quoteCheckRetryable?: boolean;
};

// Avertissements de audit_verification.py (l. 193, 198, 261) qui signalent un contrôle des citations non fait.
const QUOTE_CHECK_SKIPPED = /verification verbatim ignoree|aucun extrait entre «/;
// Seul l'échec de lecture de la page (l. 198) peut être passager ; un item sans citation ou une adresse absente de MISSION.md ne changent pas d'un audit à l'autre.
const PAGE_UNREADABLE = /Impossible de recuperer [\s\S]*?verification verbatim ignoree/;
// Réponse HTTP 4xx définitive (404, 410, 403…) : la page ne reviendra pas d'elle-même. 408 (délai dépassé) et 429 (trop de requêtes) restent passagers.
const PAGE_GONE = /Impossible de recuperer \S+ \(HTTP Error (4\d\d)\b/;

/** Vrai quand la lecture de la page a échoué pour une raison passagère (5xx, 408, 429, réseau, délai), donc qu'un nouvel audit peut aboutir. */
function isQuoteCheckRetryable(output: string): boolean {
  if (!PAGE_UNREADABLE.test(output)) return false;
  const status = PAGE_GONE.exec(output)?.[1];
  return status === undefined || status === "408" || status === "429";
}

/** Lit la sortie du script d'audit (lignes [AVERTISSEMENT] et [ERREUR], l. 293-306 du script). */
export function parseAuditOutput(exitCode: number, output: string): AuditResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("[AVERTISSEMENT] ")) warnings.push(line.slice("[AVERTISSEMENT] ".length));
    else if (line.startsWith("[ERREUR] ")) errors.push(line.slice("[ERREUR] ".length));
  }
  // Sur la sortie brute entière : le message de la l. 198 embarque l'exception, qui peut contenir un retour à la ligne.
  return {
    exitCode,
    output,
    errors,
    warnings,
    quoteCheckSkipped: QUOTE_CHECK_SKIPPED.test(output),
    quoteCheckRetryable: isQuoteCheckRetryable(output),
  };
}

/** Rejoue le script d'audit du skill sur articles/<slug>, cwd = racine du projet. */
export async function runAudit(root: string, slug: string): Promise<AuditResult> {
  const proc = Bun.spawn(
    [CONFIG.bins.python, "./skills/conspiracy-debunk/scripts/audit_verification.py", `articles/${slug}`],
    { cwd: root, env: childEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return parseAuditOutput(exitCode, stdout + stderr);
}

/**
 * Verdict de la porte de dépôt : code ≠ 0 ou ligne DEPOT.md ≠ done : failed ;
 * contrôle des citations sauté : incomplete ; sinon green.
 */
export function auditVerdict(r: AuditResult, depotStatus: string | undefined): "green" | "incomplete" | "failed" {
  if (r.exitCode !== 0 || depotStatus !== "done") return "failed";
  if (r.quoteCheckSkipped) return "incomplete";
  return "green";
}
