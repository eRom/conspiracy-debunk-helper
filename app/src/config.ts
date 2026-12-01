import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentPreset } from "./agents.ts";

// Racine du projet : app/src/config.ts -> ../.. -> racine
const appDir = join(import.meta.dir, "..");
const projectRoot = join(appDir, "..");
const dataDir = join(appDir, "data");

/** Réglages propres à chaque poste, lus dans app/config.yml (modèle versionné : app/config.example.yml). */
export type Settings = {
  bins: { claude: string; agy: string; node: string; python: string; trash: string };
  phiRunner: string;
  pseudo: string;
  credit: boolean;
  port: number;
  forceHandoff: boolean;
};

const BIN_KEYS = ["claude", "agy", "node", "python", "trash"] as const;
const SETTING_KEYS = ["bins", "phiRunner", "pseudo", "credit", "port", "forceHandoff"] as const;

/** `~/x` devient `<HOME>/x` : le fichier de config reste portable d'un poste à l'autre. */
function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Valide le YAML des réglages. Toutes les erreurs sont réunies en un seul message :
 * clé manquante, type faux, clé inconnue (une faute de frappe ne passe pas en silence).
 */
export function parseSettings(text: string, source: string): Settings {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (err) {
    throw new Error(`${source}: invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) throw new Error(`${source}: expected a mapping of settings`);

  const errors: string[] = [];
  const requireText = (value: unknown, key: string): string => {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    errors.push(`${key} must be a non-empty string`);
    return "";
  };
  const bool = (value: unknown, key: string): boolean => {
    if (typeof value === "boolean") return value;
    errors.push(`${key} must be true or false`);
    return false;
  };

  for (const key of Object.keys(raw)) {
    if (!(SETTING_KEYS as readonly string[]).includes(key)) errors.push(`unknown key ${key}`);
  }
  const rawBins = isRecord(raw.bins) ? raw.bins : {};
  if (!isRecord(raw.bins)) errors.push("bins must be a mapping");
  for (const key of Object.keys(rawBins)) {
    if (!(BIN_KEYS as readonly string[]).includes(key)) errors.push(`unknown key bins.${key}`);
  }
  const bins = Object.fromEntries(BIN_KEYS.map((key) => [key, expandHome(requireText(rawBins[key], `bins.${key}`))])) as Settings["bins"];

  const port = raw.port;
  if (!(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535)) {
    errors.push("port must be an integer from 1 to 65535");
  }

  const settings: Settings = {
    bins,
    phiRunner: expandHome(requireText(raw.phiRunner, "phiRunner")),
    pseudo: requireText(raw.pseudo, "pseudo"),
    credit: bool(raw.credit, "credit"),
    port: port as number,
    forceHandoff: bool(raw.forceHandoff, "forceHandoff"),
  };
  if (errors.length > 0) throw new Error(`${source}: ${errors.join("; ")}`);
  return settings;
}

/** Lit app/config.yml ; absent, le démarrage s'arrête et indique le modèle à copier. */
export function loadSettings(path: string = join(appDir, "config.yml")): Settings {
  if (!existsSync(path)) {
    throw new Error(`${path} not found: copy app/config.example.yml to app/config.yml and adapt it`);
  }
  return parseSettings(readFileSync(path, "utf8"), path);
}

const settings = loadSettings();

export const CONFIG = Object.freeze({
  projectRoot,
  dataDir,
  runsDir: join(dataDir, "runs"),
  logsDir: join(dataDir, "logs"),
  bins: Object.freeze(settings.bins),
  phiRunner: settings.phiRunner,
  siteBase: "https://conspiracydebunk.info",
  pseudo: settings.pseudo,
  credit: settings.credit,
  // Port du service launchd (com.erom.debunk-desk) : un `bun start` lancé à côté échoue sur le port occupé
  // au lieu de faire tourner un second orchestrateur sur les mêmes données.
  port: settings.port,
  turnstileTimeoutS: 30,
  auditRetries: 3,
  auditRetryDelayMs: 600_000,
  publishedRefreshMs: 600_000,
  // Dépôts acceptés par jour calendaire (heure de Paris) : au-delà, le site répond 429 « Revenez demain » (constaté le 30/11/2026).
  dailyDepositLimit: 50,
  tickMs: 5_000,
  // Délai maximal d'une requête vers le site : le démarrage et le tirage ne doivent jamais rester suspendus.
  siteTimeoutMs: 10_000,
  // Quand true, la main est demandée à Romain avant tout POST, même avec un jeton Turnstile présent.
  // La variable d'environnement DESK_FORCE_HANDOFF=1 produit le même effet sans toucher au code.
  forceHandoff: settings.forceHandoff,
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
