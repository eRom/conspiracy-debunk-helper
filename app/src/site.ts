import { CONFIG } from "./config";

export type DrawnText = {
  id: string;
  genre: string;
  titre: string;
  url: string;
  date: string | null;
  rubrique: string;
  mots: number;
  jeton: string;
  delaiMinS: number;
  drawnAt: number;
};

export type PublishedItem = { titre: string; url: string; date_publication: string; contributeur: string };

export class PromptTemplateNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PromptTemplateNotFound";
  }
}

async function getJson(path: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
  const res = await fetchImpl(CONFIG.siteBase + path, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`GET ${path} a répondu ${res.status}`);
  return res.json();
}

/** Tire un texte au hasard, en excluant les ids déjà vus (même requête que le client du site). */
export async function drawText(
  exclude: string[],
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  timeoutMs: number = CONFIG.siteTimeoutMs,
): Promise<DrawnText | { finished: true }> {
  const raw = (await getJson("/api/tirage?sauf=" + encodeURIComponent(exclude.join(",")), fetchImpl, timeoutMs)) as any;
  if (raw.fini) return { finished: true };
  const t = raw.texte;
  return {
    id: t.id,
    genre: t.genre,
    titre: t.titre,
    url: t.url,
    date: t.date ?? null,
    rubrique: t.rubrique,
    mots: t.mots,
    jeton: raw.jeton,
    delaiMinS: raw.delai_min_s,
    drawnAt: now(),
  };
}

export async function fetchSiteState(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = CONFIG.siteTimeoutMs,
): Promise<{ total: number; deposes: number; restants: number }> {
  const raw = (await getJson("/api/etat", fetchImpl, timeoutMs)) as any;
  return { total: raw.total, deposes: raw.deposes, restants: raw.restants };
}

export async function fetchPublished(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = CONFIG.siteTimeoutMs,
): Promise<PublishedItem[]> {
  return (await getJson("/api/publies", fetchImpl, timeoutMs)) as PublishedItem[];
}

// Les trois seuls motifs que le modèle du site peut contenir.
const TITLE_PATTERN = "${t.titre}";
const DATE_PATTERN = "${t.date||'non indiquée'}";
const URL_PATTERN = "${t.url}";

/** Refuse un modèle contenant un antislash ou un ${...} autre que les trois motifs connus. */
function assertKnownPlaceholders(template: string): void {
  const rest = template.split(TITLE_PATTERN).join("").split(DATE_PATTERN).join("").split(URL_PATTERN).join("");
  if (rest.includes("\\") || rest.includes("${")) {
    throw new PromptTemplateNotFound("le modèle contient un antislash ou un motif ${...} inattendu");
  }
}

/** Extrait le modèle de prompt de participer.js (fonction prompt_ia) sans rien évaluer. */
export function extractPromptTemplate(js: string): string {
  const start = /function prompt_ia\(t\)\{return\s*`/.exec(js);
  if (!start) throw new PromptTemplateNotFound("fonction prompt_ia introuvable dans participer.js");
  const from = start.index + start[0].length;
  const end = js.indexOf("`;}", from);
  if (end === -1) throw new PromptTemplateNotFound("fin du modèle prompt_ia introuvable");
  const template = js.slice(from, end);
  assertKnownPlaceholders(template);
  return template;
}

/** Reproduit prompt_ia du site : substitution littérale (split/join), jamais d'évaluation. */
export function renderMission(
  template: string,
  t: { titre: string; date: string | null; url: string },
): string {
  assertKnownPlaceholders(template);
  return template
    .split(TITLE_PATTERN)
    .join(t.titre)
    .split(DATE_PATTERN)
    .join(t.date || "non indiquée")
    .split(URL_PATTERN)
    .join(t.url);
}

/** Lit /participer/, suit participer.js?v=<n>, télécharge le script et en extrait le modèle. */
export async function fetchPromptTemplate(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = CONFIG.siteTimeoutMs,
): Promise<string> {
  const page = await fetchImpl(CONFIG.siteBase + "/participer/", { signal: AbortSignal.timeout(timeoutMs) });
  if (!page.ok) throw new Error(`GET /participer/ a répondu ${page.status}`);
  const version = /participer\.js\?v=(\d+)/.exec(await page.text());
  if (!version) throw new PromptTemplateNotFound("lien participer.js?v=<n> introuvable dans /participer/");
  const script = await fetchImpl(`${CONFIG.siteBase}/participer.js?v=${version[1]}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!script.ok) throw new Error(`GET participer.js a répondu ${script.status}`);
  return extractPromptTemplate(await script.text());
}
