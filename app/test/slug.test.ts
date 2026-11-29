import { describe, expect, test } from "bun:test";
import { slugify } from "../src/slug";

describe("slugify", () => {
  const known: [string, string][] = [
    [
      "Plainte contre Tariq Ramadan : l'antisémitisme se déchaîne envers Henda Ayari",
      "plainte-contre-tariq-ramadan-l-antisemitisme-se-dechaine-envers-henda-ayari",
    ],
    [
      "Alex Jones et la guerre civile : l'échec d'une prophétie ?",
      "alex-jones-et-la-guerre-civile-l-echec-d-une-prophetie",
    ],
    ["Boston : les théories conspirationnistes fleurissent", "boston-les-theories-conspirationnistes-fleurissent"],
    [
      "Venezuela : l'opposant Henrique Capriles, cible de la théorie du complot",
      "venezuela-l-opposant-henrique-capriles-cible-de-la-theorie-du-complot",
    ],
    [
      "« Conspire », thème de l'édition 2008 du festival Transmediale de Berlin",
      "conspire-theme-de-l-edition-2008-du-festival-transmediale-de-berlin",
    ],
    ["La pensée à l'ère du ragot planétaire", "la-pensee-a-l-ere-du-ragot-planetaire"],
    [
      "Le rap anti-conspi d'Akhenaton... qui va plaire aux conspirationnistes",
      "le-rap-anti-conspi-d-akhenaton-qui-va-plaire-aux-conspirationnistes",
    ],
  ];

  for (const [title, slug] of known) {
    test(`slugifies "${title}"`, () => {
      expect(slugify(title)).toBe(slug);
    });
  }

  test("a title with no letters gives an empty slug", () => {
    expect(slugify("« … »")).toBe("");
  });

  test("ligatures are expanded", () => {
    expect(slugify("Le cœur de l'œuvre")).toBe("le-coeur-de-l-oeuvre");
    expect(slugify("Œdipe et l'Æther")).toBe("oedipe-et-l-aether");
  });

  test("typographic apostrophe behaves like the straight one", () => {
    expect(slugify("l’état")).toBe("l-etat");
  });
});
