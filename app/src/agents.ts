import { spawn } from "node:child_process";
import { CONFIG, childEnv } from "./config.ts";

export type AgentPreset = {
  id: string;
  label: string;
  kind: "claude" | "agy";
  model: string;
  effort: string;
};

const RESUME_CONFIRMATION = " NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger.";

/**
 * Consigne envoyée à l'agent. Dès que des livrables existent (`resuming`) ou qu'un audit a échoué,
 * la confirmation évite que la skill (étape 1.3) la demande à un agent sans terminal. `auditOutput` la complète.
 */
export function buildPrompt(slug: string, auditOutput?: string, resuming = false): string {
  const base = `Utilise la skill conspiracy-debunk pour vérifier le dossier articles/${slug}/.`;
  if (auditOutput === undefined) return resuming ? base + RESUME_CONFIRMATION : base;
  return base + RESUME_CONFIRMATION + " Le dernier audit a échoué avec : " + auditOutput;
}

/** Ligne de commande complète (binaire absolu en tête). Le prompt reste le dernier argument pour agy. */
export function buildAgentCommand(preset: AgentPreset, prompt: string, resumeId?: string): string[] {
  if (preset.kind === "claude") {
    return [
      CONFIG.bins.claude,
      "-p", prompt,
      "--model", preset.model,
      "--effort", preset.effort,
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
      ...(resumeId ? ["--resume", resumeId] : []),
    ];
  }
  return [
    CONFIG.bins.agy,
    "--model", preset.model,
    "--effort", preset.effort,
    "--dangerously-skip-permissions",
    "--output-format", "stream-json",
    ...(resumeId ? ["--conversation", resumeId] : []),
    "-p", prompt,
  ];
}

/**
 * Lance `cmd` dans son propre groupe de processus, détaché du serveur : la sortie va dans
 * `logPath`, le code de sortie dans `exitPath`. Rend le pid du groupe.
 */
export function launchDetached(cmd: string[], logPath: string, exitPath: string, cwd: string): number {
  const child = spawn("/bin/sh", ["-c", '"$@" >"$DESK_LOG" 2>&1; echo $? >"$DESK_EXIT"', "sh", ...cmd], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: childEnv({ DESK_LOG: logPath, DESK_EXIT: exitPath }),
  });
  // Sans écouteur, un cwd inexistant émet un 'error' (ENOENT) non géré qui ferait tomber le serveur.
  child.on("error", () => {});
  child.unref();
  if (child.pid === undefined) throw new Error("agent launch failed: no pid");
  return child.pid;
}

export function isAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM : le processus existe mais n'est pas à nous
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Code de sortie, ou null si le fichier est absent ou vide (`echo $? >f` crée le fichier avant d'écrire). */
export async function readExitCode(exitPath: string): Promise<number | null> {
  const file = Bun.file(exitPath);
  if (!(await file.exists())) return null;
  const text = (await file.text()).trim();
  if (text === "") return null;
  const code = Number(text);
  return Number.isInteger(code) ? code : null;
}

/** SIGTERM au groupe du run. Sans effet si pid absent ou <= 0 : kill(-0) tuerait le groupe du serveur. */
export function stopRun(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // groupe déjà terminé
  }
}
