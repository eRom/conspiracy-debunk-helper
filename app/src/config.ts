import { join } from "node:path";
import type { AgentPreset } from "./agents.ts";

// Racine du projet : app/src/config.ts -> ../.. -> racine
const projectRoot = join(import.meta.dir, "..", "..");
const dataDir = join(projectRoot, "app", "data");

export const CONFIG = Object.freeze({
  projectRoot,
  dataDir,
  runsDir: join(dataDir, "runs"),
  logsDir: join(dataDir, "logs"),
  bins: Object.freeze({
    claude: "/Users/recarnot/.local/bin/claude",
    agy: "/Users/recarnot/.local/bin/agy",
    node: "/opt/homebrew/bin/node",
    python: "/opt/homebrew/bin/python3",
    trash: "/usr/bin/trash",
  }),
  phiRunner: "/Users/recarnot/.claude/skills/phi-browser/scripts/runner.mjs",
  siteBase: "https://conspiracydebunk.info",
  pseudo: "eRom",
  credit: true,
  // Port du service launchd (com.erom.debunk-desk) : un `bun start` lancé à côté échoue sur le port occupé
  // au lieu de faire tourner un second orchestrateur sur les mêmes données.
  port: 7914,
  turnstileTimeoutS: 30,
  auditRetries: 3,
  auditRetryDelayMs: 600_000,
  publishedRefreshMs: 600_000,
  tickMs: 5_000,
  // Délai maximal d'une requête vers le site : le démarrage et le tirage ne doivent jamais rester suspendus.
  siteTimeoutMs: 10_000,
  // Quand true, la main est demandée à Romain avant tout POST, même avec un jeton Turnstile présent.
  // La variable d'environnement DESK_FORCE_HANDOFF=1 produit le même effet sans toucher au code.
  forceHandoff: false,
});

/** Port demandé par DESK_PORT : un entier de 1 à 65535, sinon on garde le port par défaut. */
export function resolvePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  const port = Number(raw.trim());
  return port >= 1 && port <= 65535 ? port : fallback;
}

/**
 * Origine publique acceptée en plus de localhost (DESK_PUBLIC_ORIGIN), par exemple l'URL
 * `tailscale serve` du poste. Seule une origine https nue (ni chemin, ni requête, ni identifiants) est retenue :
 * toute autre valeur est ignorée et le poste reste limité à localhost.
 */
export function resolvePublicOrigin(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  return url.origin;
}

/**
 * Environnement des processus lancés (agents, runner Phi) : copie de process.env
 * sans CLAUDECODE ni variable préfixée CLAUDE_CODE_ ou ORCA_, puis fusion de `extra`.
 */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key.startsWith("ORCA_")) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export const AGENT_PRESETS: Readonly<Record<string, AgentPreset>> = Object.freeze({
  "claude-opus-medium": {
    id: "claude-opus-medium",
    label: "Claude Opus 5.5 · medium",
    kind: "claude",
    model: "claude-opus-5-5",
    effort: "medium",
  },
  "agy-neon-high": {
    id: "agy-neon-high",
    label: "agy · Gemini 4 Neon high",
    kind: "agy",
    model: "gemini-4-neon",
    effort: "high",
  },
});
