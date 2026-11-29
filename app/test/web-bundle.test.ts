import { expect, test } from "bun:test";
import { join } from "node:path";

// La page doit se compiler telle que le serveur la sert : imports résolus, feuille de styles et jetons inclus.
test("la page web se compile avec ses scripts et sa feuille de styles", async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "web", "index.html")], outdir: undefined });
  expect(result.success).toBe(true);
  const kinds = result.outputs.map((o) => o.type.split(";")[0]);
  expect(kinds).toContain("text/html");
  expect(kinds).toContain("text/javascript");
  expect(kinds).toContain("text/css");
  const css = await result.outputs.find((o) => o.type.startsWith("text/css"))!.text();
  expect(css).toContain("--accent-blue");
  expect(css).toContain(".panel");
});
