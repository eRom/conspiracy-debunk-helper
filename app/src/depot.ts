import { constants } from "node:fs";
import { copyFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Ligne du tableau DEPOT.md. `folder` est donné sans les backticks
 * (ex. `articles/x/`), `date` au format JJ-MM-AAAA.
 */
export type DepotRow = {
  title: string;
  folder: string;
  date: string;
  depotId: string;
  status: string;
};

/** Aucune ligne du tableau ne porte ce dossier. */
export class DepotRowNotFound extends Error {
  constructor(folder: string) {
    super(`no DEPOT.md row for folder ${folder}`);
    this.name = "DepotRowNotFound";
  }
}

// La règle vit dans un module sans dépendance (le navigateur l'importe aussi) ; réexportée pour les imports existants.
export { DEPOT_ID_PATTERN } from "./depot-id.ts";

const COLUMN_COUNT = 5;
const DEPOT_ID_COLUMN = 3;

type Line = { text: string; start: number };

/** Découpe le texte en lignes en gardant la position de départ de chacune. */
function splitLines(md: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start <= md.length) {
    const end = md.indexOf("\n", start);
    if (end === -1) {
      lines.push({ text: md.slice(start), start });
      break;
    }
    lines.push({ text: md.slice(start, end), start });
    start = end + 1;
  }
  return lines;
}

/** Bornes (relatives à la ligne) des cellules : entre deux `|` non échappés. */
function cellSpans(line: string): { start: number; end: number }[] {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") pipes.push(i);
  }
  const spans: { start: number; end: number }[] = [];
  for (let i = 0; i + 1 < pipes.length; i++) spans.push({ start: pipes[i] + 1, end: pipes[i + 1] });
  return spans;
}

const isTableLine = (line: string) => line.startsWith("|");

const isSeparatorLine = (line: string) =>
  cellSpans(line).every(({ start, end }) => /^\s*:?-+:?\s*$/.test(line.slice(start, end)));

const unescapeCell = (raw: string) => raw.trim().replace(/\\\|/g, "|");
const escapeCell = (value: string) => value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const stripBackticks = (value: string) => value.replace(/^`+|`+$/g, "");

/** Lignes de données du tableau (hors en-tête et séparateur), avec leurs cellules. */
function dataLines(md: string): { line: Line; spans: { start: number; end: number }[] }[] {
  const tableLines = splitLines(md).filter((l) => isTableLine(l.text));
  return tableLines
    .slice(1) // en-tête
    .filter((l) => !isSeparatorLine(l.text))
    .map((line) => ({ line, spans: cellSpans(line.text) }))
    .filter(({ spans }) => spans.length >= COLUMN_COUNT);
}

function folderOf(line: string, spans: { start: number; end: number }[]): string {
  return stripBackticks(unescapeCell(line.slice(spans[1].start, spans[1].end)));
}

/** Lit les lignes du tableau de DEPOT.md. */
export function parseDepot(md: string): DepotRow[] {
  return dataLines(md).map(({ line, spans }) => {
    const [title, , date, depotId, status] = spans
      .slice(0, COLUMN_COUNT)
      .map(({ start, end }) => unescapeCell(line.text.slice(start, end)));
    return { title, folder: folderOf(line.text, spans), date, depotId, status };
  });
}

/** Ajoute une ligne après la dernière ligne du tableau ; le reste du texte est inchangé. */
export function appendDepotRow(md: string, row: DepotRow): string {
  const tableLines = splitLines(md).filter((l) => isTableLine(l.text));
  const last = tableLines[tableLines.length - 1];
  if (!last) throw new Error("DEPOT.md has no table");
  const rendered = `| ${escapeCell(row.title)} | \`${row.folder}\` | ${row.date} | ${row.depotId} | ${row.status} |`;
  const insertAt = last.start + last.text.length;
  return md.slice(0, insertAt) + "\n" + rendered + md.slice(insertAt);
}

/** Remplace uniquement la cellule depot_id de la ligne portant ce dossier. */
export function setDepotId(md: string, folder: string, depotId: string): string {
  for (const { line, spans } of dataLines(md)) {
    if (folderOf(line.text, spans) !== folder) continue;
    const cell = spans[DEPOT_ID_COLUMN];
    const raw = line.text.slice(cell.start, cell.end);
    const leading = raw.match(/^\s*/)?.[0] ?? " ";
    const trailing = raw.match(/\s*$/)?.[0] ?? " ";
    const from = line.start + cell.start;
    const to = line.start + cell.end;
    return md.slice(0, from) + leading + depotId + trailing + md.slice(to);
  }
  throw new DepotRowNotFound(folder);
}

/**
 * Retire la ligne portant ce dossier (avec ou sans « / » final) ; le reste du texte est inchangé.
 * Une ligne absente n'est pas une erreur : le texte revient tel quel.
 */
export function removeDepotRow(md: string, folder: string): string {
  const bare = (value: string) => value.replace(/\/+$/, "");
  let next = md;
  // De la fin vers le début : les positions des lignes précédentes restent valables.
  for (const { line, spans } of dataLines(md).reverse()) {
    if (bare(folderOf(line.text, spans)) !== bare(folder)) continue;
    const end = line.start + line.text.length;
    next = end < next.length ? next.slice(0, line.start) + next.slice(end + 1) : next.slice(0, Math.max(0, line.start - 1));
  }
  return next;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** JJ-MM-AAAA, en heure locale. */
export function formatDate(d: Date): string {
  return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;
}

const depotPath = (root: string) => join(root, "DEPOT.md");
const templatePath = (root: string) => join(root, "DEPOT.template.md");

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Lit DEPOT.md. Le registre n'est pas versionné : sur un clone neuf il est créé depuis
 * DEPOT.template.md, sans jamais écraser un fichier apparu entre-temps (COPYFILE_EXCL).
 */
export async function readDepot(root: string): Promise<string> {
  try {
    return await readFile(depotPath(root), "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  try {
    await copyFile(templatePath(root), depotPath(root), constants.COPYFILE_EXCL);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  return readFile(depotPath(root), "utf8");
}

/**
 * Relit DEPOT.md, applique `mutate`, puis écrit dans un fichier temporaire du même
 * dossier avant de le renommer : le fichier n'est jamais vu à moitié écrit.
 */
export async function updateDepot(root: string, mutate: (md: string) => string): Promise<void> {
  const target = depotPath(root);
  const next = mutate(await readDepot(root));
  const tmp = join(root, `.DEPOT.md.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmp, next, "utf8");
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}
