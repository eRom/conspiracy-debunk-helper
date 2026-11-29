import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CONFIG } from "../src/config";
import {
  PromptTemplateNotFound,
  drawText,
  extractPromptTemplate,
  fetchPromptTemplate,
  fetchPublished,
  fetchSiteState,
  renderMission,
} from "../src/site";

const fixtures = join(import.meta.dir, "fixtures");
const readFixture = (name: string) => Bun.file(join(fixtures, name)).text();

/** Faux fetch : enregistre les URL appelées et rend la réponse choisie par `respond`. */
function fakeFetch(respond: (url: string) => { body: string; status?: number }) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const { body, status = 200 } = respond(url);
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const wrap = (body: string) => "function prompt_ia(t){return `" + body + "`;}\n$('x')";

describe("renderMission", () => {
  const template = "T=${t.titre}|D=${t.date||'non indiquée'}|U=${t.url}";

  test("empty date renders non indiquée", () => {
    expect(renderMission(template, { titre: "a", date: "", url: "u" })).toBe("T=a|D=non indiquée|U=u");
  });

  test("null date renders non indiquée", () => {
    expect(renderMission(template, { titre: "a", date: null, url: "u" })).toBe("T=a|D=non indiquée|U=u");
  });

  test("title with dollar patterns renders literally", () => {
    const out = renderMission(template, { titre: "Prix $& et $1 et $$", date: "2020-01-02", url: "u" });
    expect(out).toBe("T=Prix $& et $1 et $$|D=2020-01-02|U=u");
  });

  test("unexpected placeholder throws", () => {
    expect(() => renderMission("x ${process.env.HOME}", { titre: "a", date: null, url: "u" })).toThrow(
      PromptTemplateNotFound,
    );
    expect(() => renderMission("x \\n y", { titre: "a", date: null, url: "u" })).toThrow(PromptTemplateNotFound);
  });

  test("renderMission matches the site prompt", async () => {
    const template = extractPromptTemplate(await readFixture("participer.js"));
    const out = renderMission(template, {
      titre: "La pensée à l'ère du ragot planétaire",
      date: "2010-12-27",
      url: "https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html",
    });
    expect(out).toBe(await readFixture("MISSION-la-pensee.md"));
  });
});

describe("extractPromptTemplate", () => {
  test("accepts a space before the backtick", () => {
    expect(extractPromptTemplate("function prompt_ia(t){return  `abc`;}")).toBe("abc");
  });

  test("missing template throws", () => {
    expect(() => extractPromptTemplate("function autre(){return 1}")).toThrow(PromptTemplateNotFound);
  });

  test("unterminated template throws", () => {
    expect(() => extractPromptTemplate("function prompt_ia(t){return `abc")).toThrow(PromptTemplateNotFound);
  });

  test("foreign placeholder or backslash throws", () => {
    expect(() => extractPromptTemplate(wrap("a ${evil()} b"))).toThrow(PromptTemplateNotFound);
    expect(() => extractPromptTemplate(wrap("a \\n b"))).toThrow(PromptTemplateNotFound);
  });
});

describe("drawText", () => {
  test("drawText sends sauf and parses", async () => {
    const body = await readFixture("tirage.json");
    const f = fakeFetch(() => ({ body }));
    const drawn = await drawText(["A1", "B2"], f.impl, () => 1234);
    expect(f.calls).toEqual(["https://conspiracydebunk.info/api/tirage?sauf=A1%2CB2"]);
    expect(drawn).toEqual({
      id: "A7606527",
      genre: "Article",
      titre: "Le rap anti-conspi d'Akhenaton... qui va plaire aux conspirationnistes",
      url: "https://www.conspiracywatch.info/le-rap-anti-conspi-d-akhenaton-qui-va-plaire-aux-conspirationnistes_a1385.html",
      date: "2015-03-25",
      rubrique: "En bref / Politique & société",
      mots: 178,
      jeton: "A7606527.1795958094.fake-signature-for-tests",
      delaiMinS: 120,
      drawnAt: 1234,
    });
  });

  test("drawText with nothing excluded still sends an empty sauf", async () => {
    const f = fakeFetch(() => ({ body: '{"fini":true}' }));
    await drawText([], f.impl);
    expect(f.calls).toEqual(["https://conspiracydebunk.info/api/tirage?sauf="]);
  });

  test("drawText maps fini", async () => {
    const f = fakeFetch(() => ({ body: '{"fini":true}' }));
    expect(await drawText(["A1"], f.impl)).toEqual({ finished: true });
  });

  test("drawText keeps a null date", async () => {
    const raw = JSON.parse(await readFixture("tirage.json"));
    raw.texte.date = null;
    const f = fakeFetch(() => ({ body: JSON.stringify(raw) }));
    const drawn = await drawText([], f.impl);
    expect("finished" in drawn).toBe(false);
    if (!("finished" in drawn)) expect(drawn.date).toBeNull();
  });

  test("drawText throws on an HTTP error", async () => {
    const f = fakeFetch(() => ({ body: "boom", status: 500 }));
    await expect(drawText([], f.impl)).rejects.toThrow(/500/);
  });
});

describe("site state and published list", () => {
  test("fetchSiteState returns total, deposes and restants", async () => {
    const f = fakeFetch(() => ({ body: '{"total":1381,"deposes":60,"restants":1321}' }));
    expect(await fetchSiteState(f.impl)).toEqual({ total: 1381, deposes: 60, restants: 1321 });
    expect(f.calls).toEqual(["https://conspiracydebunk.info/api/etat"]);
  });

  test("fetchPublished parses the fixture", async () => {
    const body = await readFixture("publies.json");
    const f = fakeFetch(() => ({ body }));
    const list = await fetchPublished(f.impl);
    expect(f.calls).toEqual(["https://conspiracydebunk.info/api/publies"]);
    expect(list.length).toBeGreaterThan(0);
    for (const item of list) {
      expect(typeof item.titre).toBe("string");
      expect(item.url).toMatch(/^https:\/\//);
      expect(item.date_publication).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof item.contributeur).toBe("string");
    }
  });
});

describe("fetchPromptTemplate", () => {
  test("follows the versioned participer.js link", async () => {
    const js = await readFixture("participer.js");
    const f = fakeFetch(url =>
      url.endsWith("/participer/")
        ? { body: '<script src="/participer.js?v=7" defer></script>' }
        : { body: js },
    );
    const template = await fetchPromptTemplate(f.impl);
    expect(f.calls).toEqual([
      "https://conspiracydebunk.info/participer/",
      "https://conspiracydebunk.info/participer.js?v=7",
    ]);
    expect(template.startsWith("MISSION")).toBe(true);
    expect(template).toContain("${t.url}");
  });

  test("page without participer.js link throws", async () => {
    const f = fakeFetch(() => ({ body: "<html></html>" }));
    await expect(fetchPromptTemplate(f.impl)).rejects.toThrow(PromptTemplateNotFound);
  });
});

describe("site fetch timeout (D6)", () => {
  /** Faux fetch qui ne répond jamais et ne se réveille que sur l'abandon du signal. */
  function hangingFetch() {
    const signals: Array<AbortSignal | undefined> = [];
    const impl = ((_input: unknown, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;
    return { impl, signals };
  }

  test("every site request carries an abort signal that ends a hanging fetch", async () => {
    const calls: Array<(f: typeof fetch) => Promise<unknown>> = [
      (f) => drawText([], f, Date.now, 30),
      (f) => fetchSiteState(f, 30),
      (f) => fetchPublished(f, 30),
      (f) => fetchPromptTemplate(f, 30),
    ];
    for (const call of calls) {
      const { impl, signals } = hangingFetch();
      const started = Date.now();
      await expect(call(impl)).rejects.toBeDefined();
      expect(Date.now() - started).toBeLessThan(2000);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
    }
  });

  test("the second request of the prompt template is also bounded", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const impl = ((input: unknown, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      if (String(input).endsWith("/participer/")) return Promise.resolve(new Response('<script src="/participer.js?v=7"></script>'));
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    await expect(fetchPromptTemplate(impl, 30)).rejects.toBeDefined();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  test("the default timeout is 10 s", async () => {
    const { impl, signals } = hangingFetch();
    void fetchSiteState(impl).catch(() => {});
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]!.aborted).toBe(false);
    expect(CONFIG.siteTimeoutMs).toBe(10_000);
  });
});
