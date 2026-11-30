import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DepotRowNotFound,
  appendDepotRow,
  formatDate,
  parseDepot,
  readDepot,
  removeDepotRow,
  setDepotId,
  updateDepot,
} from "../src/depot";

const fixturePath = join(import.meta.dir, "fixtures", "DEPOT.md");
// Le modèle réellement versionné à la racine du dépôt, celui qu'un clone neuf reçoit.
const templatePath = join(import.meta.dir, "..", "..", "DEPOT.template.md");

describe("depot (pure functions)", () => {
  let md = "";
  beforeEach(async () => {
    md = await readFile(fixturePath, "utf8");
  });

  test("parseDepot on fixture", () => {
    const rows = parseDepot(md);
    expect(rows).toHaveLength(6);
    expect(rows[1]).toEqual({
      title: "Plainte contre Tariq Ramadan : l'antisémitisme se déchaîne envers Henda Ayari",
      folder: "articles/plainte-contre-tariq-ramadan-l-antisemitisme-se-dechaine-envers-henda-ayari/",
      date: "29-11-2026",
      depotId: "ac3620e1",
      status: "done",
    });
    // Les lignes avec des espaces apres le dernier | sont lues comme les autres.
    expect(rows.map((r) => r.status)).toEqual(["done", "done", "done", "done", "done", "done"]);
  });

  test("appendDepotRow appends after last row", () => {
    const row = {
      title: "Nouvel article",
      folder: "articles/nouvel-article/",
      date: "30-11-2026",
      depotId: "NA",
      status: "todo",
    };
    const out = appendDepotRow(md, row);
    const lastRowEnd = md.lastIndexOf("|") + 1;
    const lineEnd = md.indexOf("\n", lastRowEnd);
    const insertAt = lineEnd === -1 ? md.length : lineEnd;
    // Tout le texte d'origine est conserve octet pour octet autour de la ligne ajoutee.
    expect(out.slice(0, insertAt)).toBe(md.slice(0, insertAt));
    expect(out.slice(out.length - (md.length - insertAt))).toBe(md.slice(insertAt));
    expect(out.split("\n").filter((l) => l.startsWith("| Nouvel article"))).toEqual([
      "| Nouvel article | `articles/nouvel-article/` | 30-11-2026 | NA | todo |",
    ]);
    const rows = parseDepot(out);
    expect(rows).toHaveLength(7);
    expect(rows[6]).toEqual(row);
  });

  test("appendDepotRow works when the file has no trailing newline", () => {
    const bare = md.trimEnd();
    const out = appendDepotRow(bare, { title: "X", folder: "articles/x/", date: "01-01-2027", depotId: "NA", status: "todo" });
    expect(out.startsWith(bare + "\n| X |")).toBe(true);
    expect(parseDepot(out)).toHaveLength(7);
  });

  test("appendDepotRow escapes pipes", () => {
    const row = {
      title: "A | B : un titre avec pipe",
      folder: "articles/a-b-un-titre-avec-pipe/",
      date: "30-11-2026",
      depotId: "NA",
      status: "todo",
    };
    const rows = parseDepot(appendDepotRow(md, row));
    expect(rows).toHaveLength(7);
    expect(rows[6]).toEqual(row);
  });

  test("setDepotId replaces only the depot cell", () => {
    const folder = "articles/boston-les-theories-conspirationnistes-fleurissent/";
    const out = setDepotId(md, folder, "deadbeef");
    const before = md.split("\n");
    const after = out.split("\n");
    expect(after).toHaveLength(before.length);
    const changed = after.map((l, i) => i).filter((i) => after[i] !== before[i]);
    expect(changed).toHaveLength(1);
    expect(after[changed[0]]).toBe(before[changed[0]].replace("d6ba28bd", "deadbeef"));
    expect(parseDepot(out).find((r) => r.folder === folder)?.depotId).toBe("deadbeef");
  });

  test("setDepotId keeps a concurrently edited row", () => {
    const edited = md.replace(
      "| 29-11-2026 | c8fe0ee2 | done |",
      "| 29-11-2026 | c8fe0ee2 | in-progress |",
    );
    expect(edited).not.toBe(md);
    const out = setDepotId(edited, "articles/boston-les-theories-conspirationnistes-fleurissent/", "deadbeef");
    const rows = parseDepot(out);
    expect(rows[2].status).toBe("in-progress");
    expect(rows[3].depotId).toBe("deadbeef");
  });

  test("setDepotId throws DepotRowNotFound for an unknown folder", () => {
    expect(() => setDepotId(md, "articles/inconnu/", "x")).toThrow(DepotRowNotFound);
  });

  test("removeDepotRow drops only the matching row, wherever it sits", () => {
    const rows = parseDepot(md);
    for (const target of [rows[0], rows[3], rows[rows.length - 1]]) {
      const out = removeDepotRow(md, target.folder);
      expect(parseDepot(out).map((r) => r.folder)).toEqual(rows.filter((r) => r !== target).map((r) => r.folder));
      expect(out.split("\n")).toHaveLength(md.split("\n").length - 1);
    }
  });

  test("removeDepotRow also drops the last row of a file without a final newline", () => {
    const bare = md.replace(/\s+$/, "");
    const rows = parseDepot(bare);
    const out = removeDepotRow(bare, rows[rows.length - 1].folder);
    expect(parseDepot(out)).toHaveLength(rows.length - 1);
    expect(out.endsWith("\n")).toBe(false);
  });

  test("removeDepotRow matches the folder with or without its final slash and ignores an unknown one", () => {
    const folder = "articles/boston-les-theories-conspirationnistes-fleurissent/";
    expect(parseDepot(removeDepotRow(md, folder.slice(0, -1))).some((r) => r.folder === folder)).toBe(false);
    expect(removeDepotRow(md, "articles/inconnu/")).toBe(md);
  });

  test("formatDate", () => {
    expect(formatDate(new Date(2026, 10, 29))).toBe("29-11-2026");
    expect(formatDate(new Date(2027, 0, 5))).toBe("05-01-2027");
  });
});

describe("depot (files)", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "depot-test-"));
    await copyFile(fixturePath, join(root, "DEPOT.md"));
  });
  afterEach(async () => {
    // Nettoyage via la corbeille macOS (jamais de suppression definitive).
    await Bun.spawn(["/usr/bin/trash", root]).exited;
  });

  test("readDepot reads DEPOT.md from the given root", async () => {
    expect(await readDepot(root)).toBe(await readFile(fixturePath, "utf8"));
  });

  test("readDepot never overwrites an existing DEPOT.md with the template", async () => {
    await copyFile(templatePath, join(root, "DEPOT.template.md"));
    expect(await readDepot(root)).toBe(await readFile(fixturePath, "utf8"));
  });

  test("updateDepot is atomic", async () => {
    await updateDepot(root, (md) => setDepotId(md, "articles/boston-les-theories-conspirationnistes-fleurissent/", "deadbeef"));
    expect(await readdir(root)).toEqual(["DEPOT.md"]);
    expect(parseDepot(await readDepot(root))[3].depotId).toBe("deadbeef");
  });

  test("updateDepot re-reads the file before applying the mutation", async () => {
    await updateDepot(root, (md) => md + "\n<!-- first -->\n");
    await updateDepot(root, (md) => md + "<!-- second -->\n");
    const out = await readDepot(root);
    expect(out).toContain("<!-- first -->");
    expect(out).toContain("<!-- second -->");
  });

  test("updateDepot leaves the file untouched when the mutation throws", async () => {
    const original = await readDepot(root);
    await expect(updateDepot(root, () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await readDepot(root)).toBe(original);
    expect(await readdir(root)).toEqual(["DEPOT.md"]);
  });
});

describe("depot (fresh clone)", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "depot-fresh-"));
    await copyFile(templatePath, join(root, "DEPOT.template.md"));
  });
  afterEach(async () => {
    await Bun.spawn(["/usr/bin/trash", root]).exited;
  });

  test("readDepot creates DEPOT.md from DEPOT.template.md when it is missing", async () => {
    const md = await readDepot(root);
    expect(md).toBe(await readFile(templatePath, "utf8"));
    expect(await readFile(join(root, "DEPOT.md"), "utf8")).toBe(md);
    expect(parseDepot(md)).toEqual([]);
  });

  test("the first launch on a fresh clone lands its row in the empty table", async () => {
    const folder = "articles/premier-article/";
    await updateDepot(root, (md) =>
      appendDepotRow(md, { title: "Premier article", folder, date: "30-11-2026", depotId: "NA", status: "todo" }),
    );
    expect(parseDepot(await readDepot(root))).toEqual([
      { title: "Premier article", folder, date: "30-11-2026", depotId: "NA", status: "todo" },
    ]);
  });
});
