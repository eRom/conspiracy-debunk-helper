import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG } from "./config.ts";
import { DEPOT_ID_PATTERN } from "./depot.ts";
import { runPhiScript } from "./phi.ts";
import type { RunRecord, RunStatus } from "./runs.ts";

/** Corps du POST /api/depot ; les noms sont imposés par le client du site (participer.js). */
export type DepositPayload = {
  texte_id: string;
  jeton: string;
  verification: string;
  pseudo: string;
  credit: boolean;
};

export type RunnerOutput =
  | { kind: "response"; status: number; body: any }
  | { kind: "handoff_timeout" }
  | { kind: "gone" }
  | { kind: "error"; message: string; afterPosting: boolean };

export type DepositOutcome = {
  status: RunStatus;
  depotId?: string;
  message?: string;
  retryAfterS?: number;
  stopQueue?: boolean;
  // Statut HTTP de la réponse du site, pour le journal.
  httpStatus?: number;
};

// Dossier dédié aux payloads (jamais sous runsDir : loadRuns y lit tous les *.json).
export const DEFAULT_PAYLOAD_DIR = join(CONFIG.dataDir, "payloads");

const HANDOFF_TIMEOUT_S = 1800;
// Relecture du jeton après la main rendue : une seule, courte.
const TOKEN_REREAD_S = 5;
const MAX_QUEUED_ATTEMPTS = 5;
const MAX_RAW_BODY_CHARS = 500;
const MIN_SECRET_LENGTH = 8;
const HANDOFF_MESSAGE = "Turnstile demande une vérification : valide-la puis clique « Hand back »";

// Valeur du champ rempli par le widget Turnstile ; sa longueur est truthy dès qu'un jeton existe.
const TOKEN_LENGTH_EXPR = `((document.querySelector('[name="cf-turnstile-response"]') || {}).value || '').length`;

// Expression évaluée dans la page : le jeton est lu au dernier moment, comme le fait onsubmit du site.
// Le payload est inséré (JSON) entre PAGE_POST_HEAD et PAGE_POST_TAIL, jamais interpolé dans du code.
const PAGE_POST_HEAD = "(async () => { const base = ";
const PAGE_POST_TAIL = `;
  const captcha = ((document.querySelector('[name="cf-turnstile-response"]') || {}).value) || '';
  const r = await fetch('/api/depot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({}, base, { captcha: captcha })),
  });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch (e) { body = { raw: text.slice(0, ${MAX_RAW_BODY_CHARS}) }; }
  return { status: r.status, body: body };
})()`;

/**
 * Round Phi du dépôt : ouvre /participer/, attend le jeton Turnstile, demande la main
 * à Romain si besoin, puis poste une seule fois depuis la page. Le script lit son payload
 * sur disque : aucun contenu de vérification n'est incrusté dans le texte du script.
 */
export function buildDepositScript(
  spaceName: string,
  payloadPath: string,
  turnstileTimeoutS: number,
  forceHandoff: boolean,
): string {
  const lit = (value: unknown) => JSON.stringify(value);
  return [
    `const payload = JSON.parse(require("fs").readFileSync(${lit(payloadPath)}, "utf8"));`,
    `await enterContext({ kind: "agent", name: ${lit(spaceName)} });`,
    `await openTab(${lit(CONFIG.siteBase + "/participer/")});`,
    `const tokenExpr = ${lit(TOKEN_LENGTH_EXPR)};`,
    `async function waitForToken(timeoutS) {`,
    `  try {`,
    `    const found = await waitForFunction(tokenExpr, { timeout: timeoutS });`,
    `    // Phi rend { dialog } quand une boîte de dialogue de la page est ouverte : ce n'est pas un jeton.`,
    `    return Boolean(found) && !(typeof found === "object" && found.dialog);`,
    `  } catch (e) { return false; }`,
    `}`,
    `let tokenReady = await waitForToken(${lit(turnstileTimeoutS)});`,
    `let mayPost = true;`,
    `if (!tokenReady || ${lit(forceHandoff)}) {`,
    `  cliLog(JSON.stringify({ kind: "handoff" }));`,
    `  const handed = await handOffAndWait(${lit(HANDOFF_MESSAGE)}, { timeout: ${HANDOFF_TIMEOUT_S} });`,
    `  if (handed && handed.timedOut) {`,
    `    mayPost = false;`,
    `    cliLog(JSON.stringify({ kind: "handoff_timeout" }));`,
    `  } else if (handed && handed.gone) {`,
    `    mayPost = false;`,
    `    cliLog(JSON.stringify({ kind: "gone" }));`,
    `  } else {`,
    `    tokenReady = await waitForToken(${TOKEN_REREAD_S});`,
    `    if (!tokenReady) {`,
    `      mayPost = false;`,
    `      console.error("phi-browser error: no turnstile token after hand back");`,
    `    }`,
    `  }`,
    `}`,
    `if (mayPost) {`,
    `  const expr = ${lit(PAGE_POST_HEAD)} + JSON.stringify(payload) + ${lit(PAGE_POST_TAIL)};`,
    `  cliLog(JSON.stringify({ kind: "posting" }));`,
    `  const result = await js(expr);`,
    `  cliLog(JSON.stringify({ kind: "response", status: result.status, body: result.body }));`,
    `}`,
  ].join("\n");
}

/** Round Phi qui ferme le Space (complete est toujours son propre round). */
export function buildCompleteScript(spaceName: string): string {
  return [
    `await enterContext({ kind: "agent", name: ${JSON.stringify(spaceName)} });`,
    `await complete({ success: true, message: "Round de dépôt terminé", immediate: true });`,
  ].join("\n");
}

const FINAL_KINDS = new Set(["response", "handoff_timeout", "gone"]);

function parseJsonLine(line: string): Record<string, any> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Dernière ligne JSON finale du runner ; à défaut une erreur, avec afterPosting si le POST était parti. */
export function parseRunnerOutput(stdout: string): RunnerOutput {
  let final: RunnerOutput | null = null;
  let afterPosting = false;
  let lastNoise = "";
  for (const line of stdout.split("\n")) {
    const parsed = parseJsonLine(line);
    if (parsed && typeof parsed.kind === "string") {
      if (parsed.kind === "posting") afterPosting = true;
      else if (FINAL_KINDS.has(parsed.kind)) {
        if (parsed.kind === "response") {
          final = { kind: "response", status: Number(parsed.status), body: parsed.body };
        } else {
          final = { kind: parsed.kind } as RunnerOutput;
        }
      }
      continue;
    }
    if (line.trim()) lastNoise = line.trim();
  }
  if (final) return final;
  const message = lastNoise ? lastNoise.slice(0, 300) : "no result from the Phi round";
  return { kind: "error", message, afterPosting };
}

function siteError(httpStatus: number, body: any): string {
  if (body && typeof body.erreur === "string" && body.erreur) return body.erreur;
  if (body && typeof body.raw === "string" && body.raw) return `HTTP ${httpStatus} : ${body.raw.slice(0, 200)}`;
  return `HTTP ${httpStatus}`;
}

/** Traduit la réponse du site (statuts de onsubmit dans participer.js) en statut de run. */
export function mapDepositResponse(
  httpStatus: number,
  body: any,
  opts: { replayed: boolean; secondsSinceDraw: number; delaiMinS: number; attempts: number },
): DepositOutcome {
  // Après le marqueur « posting », une réponse illisible ou en 5xx ne dit pas si le dépôt a eu lieu.
  if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus >= 500) {
    return { status: "needs_check", message: "réponse ambiguë après l'envoi : " + siteError(httpStatus, body) };
  }
  if (httpStatus === 200) {
    const raw = body?.id_depot;
    const depotId = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
    if (!DEPOT_ID_PATTERN.test(depotId)) {
      return { status: "needs_check", message: "réponse 200 sans numéro de dépôt exploitable" };
    }
    return { status: "deposited", depotId };
  }
  if (httpStatus === 202) {
    // ok + controle : le site a accepté le dépôt et le garde pour une relecture humaine, sans numéro à donner.
    if (body?.ok === true && body?.controle === true) {
      return { status: "under_review", message: body.message ?? "dépôt mis en relecture humaine par le site" };
    }
    return { status: "deposit_unclear", message: body?.message ?? siteError(httpStatus, body) };
  }
  if (httpStatus === 409) {
    return { status: opts.replayed ? "needs_check" : "conflict", message: siteError(httpStatus, body) };
  }
  if (httpStatus === 425) {
    const message = siteError(httpStatus, body);
    if (opts.attempts >= MAX_QUEUED_ATTEMPTS) return { status: "deposit_error", message };
    return {
      status: "deposit_queued",
      message,
      retryAfterS: Math.max(opts.delaiMinS - opts.secondsSinceDraw, 5),
    };
  }
  if (httpStatus === 403 || httpStatus === 429) {
    return { status: "deposit_refused", message: siteError(httpStatus, body), stopQueue: true };
  }
  const details: unknown[] = Array.isArray(body?.details) ? body.details : [];
  const base = siteError(httpStatus, body);
  return {
    status: "deposit_error",
    message: details.length > 0 ? `${base} : ${details.join(" ; ")}` : base,
  };
}

export type DepositSettings = {
  turnstileTimeoutS?: number;
  forceHandoff?: boolean;
  dryDeposit?: boolean;
  runPhi?: typeof runPhiScript;
  // Dossier du fichier payload (DEFAULT_PAYLOAD_DIR par défaut) ; surchargé par les tests.
  payloadDir?: string;
  // Dossier des journaux de round (CONFIG.logsDir par défaut) ; surchargé par les tests.
  logsDir?: string;
};

/** Ajoute une section horodatée au journal du dépôt ; une écriture qui échoue ne change jamais le résultat. */
async function appendRoundLog(logPath: string, title: string, body: string, secrets: string[]): Promise<void> {
  let text = body;
  // Ni le jeton ni le contenu de la vérification ne doivent atterrir dans un journal.
  // Les valeurs courtes sont ignorées : les masquer détruirait le journal sans rien protéger.
  for (const secret of secrets) if (secret.length >= MIN_SECRET_LENGTH) text = text.split(secret).join("[masqué]");
  try {
    await mkdir(join(logPath, ".."), { recursive: true });
    await appendFile(logPath, `${new Date().toISOString()} ${title}\n${text}${text.endsWith("\n") ? "" : "\n"}\n`);
  } catch (err) {
    console.error("deposit log not written: " + (err instanceof Error ? err.message : String(err)));
  }
}

/**
 * Dépose la vérification d'un run via Phi. Le round « complete » part dans un finally :
 * le Space ne reste jamais ouvert, quoi qu'il se soit passé.
 */
export async function depositRun(
  run: RunRecord,
  verification: string,
  opts: { replayed: boolean; onHandoff?: () => void },
  settings: DepositSettings = {},
): Promise<DepositOutcome> {
  const dryDeposit = settings.dryDeposit ?? process.env.DESK_DRY_DEPOSIT === "1";
  if (dryDeposit) return { status: "deposit_error", message: "dry run" };

  const turnstileTimeoutS = settings.turnstileTimeoutS ?? CONFIG.turnstileTimeoutS;
  const forceHandoff = settings.forceHandoff ?? (process.env.DESK_FORCE_HANDOFF === "1" || CONFIG.forceHandoff);
  const runPhi = settings.runPhi ?? runPhiScript;
  const payloadDir = settings.payloadDir ?? DEFAULT_PAYLOAD_DIR;
  const spaceName = `debunk-desk-depot-${run.slug}`;
  const payloadPath = join(payloadDir, `${run.slug}.json`);
  const logsDir = settings.logsDir ?? CONFIG.logsDir;
  const logPath = join(logsDir, `deposit-${run.slug}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  const secrets = [run.jeton, verification];

  const payload: DepositPayload = {
    texte_id: run.textId,
    jeton: run.jeton,
    verification,
    pseudo: CONFIG.pseudo,
    credit: CONFIG.credit,
  };
  try {
    await mkdir(payloadDir, { recursive: true, mode: 0o700 });
    // Le fichier porte le jeton : lisible par le seul utilisateur.
    await writeFile(payloadPath, JSON.stringify(payload), { mode: 0o600 });
  } catch (err) {
    await rm(payloadPath, { force: true }).catch(() => {});
    return { status: "deposit_error", message: `payload non écrit : ${err instanceof Error ? err.message : String(err)}` };
  }

  let output: RunnerOutput;
  try {
    const { exitCode, stdout } = await runPhi(buildDepositScript(spaceName, payloadPath, turnstileTimeoutS, forceHandoff), {
      timeoutMs: (turnstileTimeoutS + HANDOFF_TIMEOUT_S + 120) * 1000,
      onLine: (line) => {
        if (parseJsonLine(line)?.kind === "handoff") opts.onHandoff?.();
      },
    });
    await appendRoundLog(logPath, `deposit round slug=${run.slug} exit=${exitCode}`, stdout, secrets);
    output = parseRunnerOutput(stdout);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendRoundLog(logPath, `deposit round slug=${run.slug} threw`, message, secrets);
    output = { kind: "error", message, afterPosting: false };
  } finally {
    try {
      const { exitCode, stdout } = await runPhi(buildCompleteScript(spaceName), { timeoutMs: 60_000 });
      await appendRoundLog(logPath, `complete round slug=${run.slug} exit=${exitCode}`, stdout, secrets);
    } catch (err) {
      // Le Space expirera de lui-même : la fermeture est un nettoyage, jamais un résultat, mais l'échec se lit dans le journal.
      const message = err instanceof Error ? err.message : String(err);
      console.error(`complete round failed for ${run.slug}: ${message}`);
      await appendRoundLog(logPath, `complete round FAILED slug=${run.slug}`, message, secrets);
    }
    // Le payload ne survit jamais au round, quoi qu'il se soit passé.
    await rm(payloadPath, { force: true }).catch(() => {});
  }

  switch (output.kind) {
    case "response":
      return {
        ...mapDepositResponse(output.status, output.body, {
          replayed: opts.replayed,
          secondsSinceDraw: Math.floor((Date.now() - run.drawnAt) / 1000),
          delaiMinS: run.delaiMinS,
          attempts: run.depositAttempts,
        }),
        httpStatus: output.status,
      };
    case "handoff_timeout":
      return { status: "awaiting_human", message: "main non rendue" };
    case "gone":
      return { status: "deposit_error", message: "Space fermé dans Phi" };
    case "error":
      return output.afterPosting
        ? { status: "needs_check", message: `erreur après l'envoi : ${output.message}` }
        : { status: "deposit_error", message: output.message };
  }
}
