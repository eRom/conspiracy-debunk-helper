import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompleteScript,
  buildDepositScript,
  DEFAULT_PAYLOAD_DIR,
  depositRun,
  mapDepositResponse,
  parseRunnerOutput,
  type DepositPayload,
} from "../src/deposit";
import { CONFIG } from "../src/config";
import type { RunRecord } from "../src/runs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Texte piégé : guillemets, backticks, ${ et </script> doivent traverser le script intacts.
const NASTY = 'Il a dit "non" \\ `ls` ${process.env.HOME} </script><b>x</b> \n fin';
const PAYLOAD: DepositPayload = {
  texte_id: "t-123",
  jeton: "jeton-abc",
  verification: NASTY,
  pseudo: "eRom",
  credit: true,
};

type HandoffAnswer = { timedOut: true } | { gone: true } | { owner: "agent" };

type Harness = {
  logs: string[];
  exprs: string[];
  calls: string[];
  handOffAndWaitArgs: unknown[][];
  outputs: () => Array<Record<string, unknown>>;
};

/** Exécute le script généré dans une AsyncFunction avec des helpers Phi factices. */
async function execute(
  script: string,
  opts: {
    tokenWaits?: Array<number | Error | { dialog: unknown }>;
    handoff?: HandoffAnswer;
    jsResult?: (expr: string) => unknown;
    payload?: DepositPayload;
  } = {},
): Promise<Harness> {
  const logs: string[] = [];
  const exprs: string[] = [];
  const calls: string[] = [];
  const handOffAndWaitArgs: unknown[][] = [];
  const tokenWaits = [...(opts.tokenWaits ?? [837])];
  const helpers: Record<string, unknown> = {
    enterContext: async () => void calls.push("enterContext"),
    openTab: async () => void calls.push("openTab"),
    waitForFunction: async () => {
      calls.push("waitForFunction");
      const next = tokenWaits.length > 0 ? tokenWaits.shift()! : 837;
      if (next instanceof Error) throw next;
      return next;
    },
    js: async (expr: string) => {
      calls.push("js");
      exprs.push(expr);
      return opts.jsResult ? opts.jsResult(expr) : { status: 200, body: { id_depot: "d1" } };
    },
    cliLog: (value: unknown) => void logs.push(String(value)),
    handOff: async () => void calls.push("handOff"),
    waitForAgentControl: async () => void calls.push("waitForAgentControl"),
    handOffAndWait: async (...args: unknown[]) => {
      calls.push("handOffAndWait");
      handOffAndWaitArgs.push(args);
      return opts.handoff ?? { owner: "agent" };
    },
    complete: async () => void calls.push("complete"),
    require: (name: string) => {
      if (name !== "fs") throw new Error("unexpected require " + name);
      return { readFileSync: () => JSON.stringify(opts.payload ?? PAYLOAD) };
    },
  };
  const names = Object.keys(helpers);
  const fn = new AsyncFunction(...names, script);
  await fn(...names.map((n) => helpers[n]));
  return {
    logs,
    exprs,
    calls,
    handOffAndWaitArgs,
    outputs: () => logs.map((l) => JSON.parse(l)),
  };
}

/** Évalue l'expression de page capturée avec un fetch et un document factices. */
async function evalPageExpression(
  expr: string,
  fake: { token?: string; status?: number; text?: string },
): Promise<{ result: any; requests: Array<{ url: string; init: any }> }> {
  const requests: Array<{ url: string; init: any }> = [];
  const fetchFake = async (url: string, init: any) => {
    requests.push({ url, init });
    return { status: fake.status ?? 200, text: async () => fake.text ?? '{"id_depot":"d1"}' };
  };
  const documentFake = {
    querySelector: (sel: string) =>
      sel.includes("cf-turnstile-response") ? { value: fake.token ?? "tok-xyz" } : null,
  };
  const evaluate = new Function("fetch", "document", "return (" + expr + ");");
  const result = await evaluate(fetchFake, documentFake);
  return { result, requests };
}

const SCRIPT = (timeoutS = 30, force = false) =>
  buildDepositScript("debunk-desk-depot-x", "/tmp/x.payload.json", timeoutS, force);

describe("mapDepositResponse", () => {
  const base = { replayed: false, secondsSinceDraw: 100, delaiMinS: 300, attempts: 1 };

  test("a numeric depot id is accepted as a string", () => {
    expect(mapDepositResponse(200, { id_depot: 12345678 }, base)).toEqual({ status: "deposited", depotId: "12345678" });
  });

  test("a malformed or missing depot id is needs_check, never deposited (M3)", () => {
    for (const id_depot of ["ab|cd", "abc", "a".repeat(65), "d43c 2a89", "", null, undefined, { x: 1 }, true, "../etc"]) {
      const outcome = mapDepositResponse(200, { id_depot }, base);
      expect(outcome.status).toBe("needs_check");
      expect(outcome.depotId).toBeUndefined();
    }
    expect(mapDepositResponse(200, undefined, base).status).toBe("needs_check");
  });

  test("an ambiguous answer after the POST (5xx, NaN, non-integer) is needs_check (M2)", () => {
    for (const status of [500, 502, 503, 504, 599, Number.NaN, 0, 200.5]) {
      expect(mapDepositResponse(status, { raw: "<html>" }, base).status).toBe("needs_check");
    }
    // un refus net du site reste une erreur de dépôt
    for (const status of [400, 404, 413, 422]) {
      expect(mapDepositResponse(status, { erreur: "non" }, base).status).toBe("deposit_error");
    }
  });

  test("200 is deposited with the depot id", () => {
    expect(mapDepositResponse(200, { id_depot: "d43c2a89" }, base)).toMatchObject({
      status: "deposited",
      depotId: "d43c2a89",
    });
  });

  test("202 is deposit_unclear with the site message", () => {
    expect(mapDepositResponse(202, { message: "m" }, base)).toMatchObject({
      status: "deposit_unclear",
      message: "m",
    });
  });

  test("202 with ok and controle is under_review: accepted, held for human review, no number to type", () => {
    const body = { ok: true, controle: true, message: "Merci. Votre dépôt contient des formulations qui demandent une relecture humaine avant traitement." };
    expect(mapDepositResponse(202, body, base)).toMatchObject({ status: "under_review", message: body.message });
    expect(mapDepositResponse(202, { ok: true, controle: true }, base).status).toBe("under_review");
    // sans ok ni controle, la 202 reste ambiguë
    expect(mapDepositResponse(202, { controle: true, message: "m" }, base).status).toBe("deposit_unclear");
    expect(mapDepositResponse(202, { ok: false, controle: true, message: "m" }, base).status).toBe("deposit_unclear");
  });

  test("409 is conflict, or needs_check when the deposit was replayed", () => {
    expect(mapDepositResponse(409, { erreur: "déjà vérifié" }, base)).toMatchObject({
      status: "conflict",
      message: "déjà vérifié",
    });
    expect(mapDepositResponse(409, { erreur: "déjà vérifié" }, { ...base, replayed: true }).status).toBe(
      "needs_check",
    );
  });

  test("425 queues with a retry delay of at least 5 s, and errors out from 5 attempts", () => {
    expect(mapDepositResponse(425, { erreur: "trop tôt" }, base)).toMatchObject({
      status: "deposit_queued",
      retryAfterS: 200,
    });
    expect(
      mapDepositResponse(425, { erreur: "trop tôt" }, { ...base, secondsSinceDraw: 299 }).retryAfterS,
    ).toBe(5);
    expect(
      mapDepositResponse(425, { erreur: "trop tôt" }, { ...base, secondsSinceDraw: 900 }).retryAfterS,
    ).toBe(5);
    expect(mapDepositResponse(425, { erreur: "trop tôt" }, { ...base, attempts: 4 }).status).toBe(
      "deposit_queued",
    );
    expect(mapDepositResponse(425, { erreur: "trop tôt" }, { ...base, attempts: 5 })).toMatchObject({
      status: "deposit_error",
      message: "trop tôt",
    });
  });

  test("403 and 429 are deposit_refused and stop the queue", () => {
    for (const code of [403, 429]) {
      expect(mapDepositResponse(code, { erreur: "refus" }, base)).toMatchObject({
        status: "deposit_refused",
        stopQueue: true,
        message: "refus",
      });
    }
  });

  test("other statuses are deposit_error, details joined in the message", () => {
    expect(mapDepositResponse(400, { erreur: "e", details: ["a", "b"] }, base)).toMatchObject({
      status: "deposit_error",
      message: "e : a ; b",
    });
    expect(mapDepositResponse(400, { erreur: "e" }, base).message).toBe("e");
    expect(mapDepositResponse(422, { raw: "<html>unprocessable</html>" }, base)).toMatchObject({
      status: "deposit_error",
    });
  });
});

describe("parseRunnerOutput", () => {
  test("ignores noise and markers, keeps the last final line", () => {
    const out = [
      "phi-browser: connecting",
      JSON.stringify({ kind: "handoff" }),
      "not json {",
      JSON.stringify({ kind: "posting" }),
      JSON.stringify({ kind: "response", status: 425, body: { erreur: "x" } }),
      "trailing noise",
    ].join("\n");
    expect(parseRunnerOutput(out)).toEqual({ kind: "response", status: 425, body: { erreur: "x" } });
  });

  test("handoff_timeout and gone are final", () => {
    expect(parseRunnerOutput('{"kind":"handoff"}\n{"kind":"handoff_timeout"}')).toEqual({ kind: "handoff_timeout" });
    expect(parseRunnerOutput('{"kind":"handoff"}\n{"kind":"gone"}')).toEqual({ kind: "gone" });
  });

  test("no final line is an error, afterPosting only once posting was seen", () => {
    expect(parseRunnerOutput("phi-browser error: boom")).toMatchObject({
      kind: "error",
      afterPosting: false,
      message: expect.stringContaining("boom"),
    });
    expect(parseRunnerOutput('{"kind":"posting"}\nphi-browser error: fetch failed')).toMatchObject({
      kind: "error",
      afterPosting: true,
      message: expect.stringContaining("fetch failed"),
    });
    expect(parseRunnerOutput('{"kind":"handoff"}')).toMatchObject({ kind: "error", afterPosting: false });
    expect(parseRunnerOutput("")).toMatchObject({ kind: "error", afterPosting: false });
  });
});

describe("deposit script", () => {
  test("posts the payload once, with the captcha read from the page", async () => {
    const h = await execute(SCRIPT());
    expect(h.exprs).toHaveLength(1);
    const { result, requests } = await evalPageExpression(h.exprs[0]!, { token: "tok-xyz" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/api/depot");
    expect(requests[0]!.init.method).toBe("POST");
    expect(requests[0]!.init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(requests[0]!.init.body)).toEqual({ ...PAYLOAD, captcha: "tok-xyz" });
    expect(JSON.parse(requests[0]!.init.body).verification).toBe(NASTY);
    expect(result).toEqual({ status: 200, body: { id_depot: "d1" } });
  });

  test("logs posting right before the POST, then the response", async () => {
    const h = await execute(SCRIPT());
    const kinds = h.outputs().map((o) => o.kind);
    expect(kinds).toEqual(["posting", "response"]);
    expect(h.calls.indexOf("js")).toBeGreaterThan(-1);
    expect(h.outputs()[1]).toEqual({ kind: "response", status: 200, body: { id_depot: "d1" } });
    expect(h.calls).not.toContain("handOffAndWait");
    expect(h.calls).not.toContain("complete");
  });

  test("turnstile timeout hands off, then posts once the token is back", async () => {
    const h = await execute(SCRIPT(), { tokenWaits: [new Error("timeout"), 837], handoff: { owner: "agent" } });
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "posting", "response"]);
    expect(h.handOffAndWaitArgs).toHaveLength(1);
    expect(h.handOffAndWaitArgs[0]![1]).toEqual({ timeout: 1800 });
    expect(h.exprs).toHaveLength(1);
  });

  test("turnstile timeout then handoff timeout never posts", async () => {
    const h = await execute(SCRIPT(), { tokenWaits: [new Error("timeout")], handoff: { timedOut: true } });
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "handoff_timeout"]);
    expect(h.exprs).toHaveLength(0);
    expect(h.handOffAndWaitArgs[0]![1]).toEqual({ timeout: 1800 });
  });

  test("turnstile timeout then Space gone never posts", async () => {
    const h = await execute(SCRIPT(), { tokenWaits: [new Error("timeout")], handoff: { gone: true } });
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "gone"]);
    expect(h.exprs).toHaveLength(0);
  });

  test("dialog result is not a token", async () => {
    // Phi rend { dialog } quand une boîte de dialogue de la page est ouverte : ce n'est pas un jeton.
    const h = await execute(SCRIPT(), {
      tokenWaits: [{ dialog: { type: "alert" } } as any, 837],
      handoff: { owner: "agent" },
    });
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "posting", "response"]);
    expect(h.calls.indexOf("handOffAndWait")).toBeLessThan(h.calls.indexOf("js"));
  });

  test("dialog result after hand back does not post", async () => {
    const h = await execute(SCRIPT(), {
      tokenWaits: [{ dialog: {} } as any, { dialog: {} } as any],
      handoff: { owner: "agent" },
    });
    expect(h.exprs).toHaveLength(0);
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff"]);
  });

  test("hand back without a token does not post", async () => {
    const h = await execute(SCRIPT(), {
      tokenWaits: [new Error("timeout"), new Error("timeout")],
      handoff: { owner: "agent" },
    });
    expect(h.exprs).toHaveLength(0);
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff"]);
  });

  test("force handoff asks before posting even with a token", async () => {
    const h = await execute(SCRIPT(30, true), { tokenWaits: [837], handoff: { owner: "agent" } });
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "posting", "response"]);
    expect(h.calls.indexOf("handOffAndWait")).toBeGreaterThan(-1);
    expect(h.calls.indexOf("handOffAndWait")).toBeLessThan(h.calls.indexOf("js"));
    expect(h.exprs).toHaveLength(1);
  });

  test("force handoff with a handoff timeout never posts", async () => {
    const h = await execute(SCRIPT(30, true), { handoff: { timedOut: true } });
    expect(h.exprs).toHaveLength(0);
    expect(h.outputs().map((o) => o.kind)).toEqual(["handoff", "handoff_timeout"]);
  });

  test("an error thrown by the POST propagates out of the script", async () => {
    await expect(
      execute(SCRIPT(), {
        jsResult: () => {
          throw new Error("fetch failed");
        },
      }),
    ).rejects.toThrow("fetch failed");
  });

  test("non-JSON body is handled", async () => {
    const h = await execute(SCRIPT());
    const html = "<html>" + "x".repeat(800) + "</html>";
    const { result } = await evalPageExpression(h.exprs[0]!, { status: 502, text: html });
    expect(result.status).toBe(502);
    expect(result.body.raw).toHaveLength(500);
    expect(result.body.raw).toBe(html.slice(0, 500));
  });
});

describe("complete script", () => {
  test("enters the Space and completes immediately", async () => {
    const script = buildCompleteScript("debunk-desk-depot-x");
    const captured: unknown[] = [];
    const names = ["enterContext", "complete"];
    const fn = new AsyncFunction(...names, script);
    await fn(
      async (arg: unknown) => void captured.push(["enterContext", arg]),
      async (arg: unknown) => void captured.push(["complete", arg]),
    );
    expect(captured[0]).toEqual(["enterContext", { kind: "agent", name: "debunk-desk-depot-x" }]);
    expect(captured[1]).toMatchObject(["complete", { immediate: true }]);
  });
});

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    slug: "un-article",
    folder: "articles/un-article",
    textId: "t-123",
    jeton: "jeton-abc",
    drawnAt: Date.now() - 100_000,
    title: "Un article",
    url: "https://www.conspiracywatch.info/un-article.html",
    date: null,
    agentId: "claude-opus-medium",
    delaiMinS: 300,
    logPath: "x",
    exitPath: "y",
    startedAt: Date.now() - 100_000,
    status: "depositing",
    auditAttempts: 0,
    depositAttempts: 1,
    history: [],
    ...overrides,
  };
}

describe("depositRun", () => {
  async function withFakePhi(stdouts: string[], opts: { throwOnDeposit?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "deposit-test-"));
    const scripts: string[] = [];
    const timeouts: Array<number | undefined> = [];
    const seen: { payload?: string; mode?: number } = {};
    let round = 0;
    const runPhi = async (script: string, o: { timeoutMs?: number; onLine?: (l: string) => void } = {}) => {
      scripts.push(script);
      timeouts.push(o.timeoutMs);
      if (round === 0) {
        // Le payload doit exister pendant le round de dépôt.
        const path = join(dir, "un-article.json");
        seen.payload = await readFile(path, "utf8").catch(() => undefined);
        seen.mode = (await stat(path).catch(() => null))?.mode;
        if (opts.throwOnDeposit) {
          round++;
          throw new Error("spawn failed");
        }
      }
      const stdout = stdouts[round++] ?? "";
      for (const line of stdout.split("\n")) o.onLine?.(line);
      return { exitCode: 0, stdout };
    };
    const logsDir = await mkdtemp(join(tmpdir(), "deposit-logs-"));
    return { dir, logsDir, scripts, timeouts, seen, runPhi, settings: { payloadDir: dir, logsDir, runPhi, turnstileTimeoutS: 30, forceHandoff: false, dryDeposit: false } };
  }

  test("dry deposit never runs Phi", async () => {
    const f = await withFakePhi([]);
    const outcome = await depositRun(makeRun(), "texte", { replayed: false }, { ...f.settings, dryDeposit: true });
    expect(outcome).toEqual({ status: "deposit_error", message: "dry run" });
    expect(f.scripts).toHaveLength(0);
  });

  test("writes the payload file, runs the deposit round then the complete round", async () => {
    const f = await withFakePhi([
      '{"kind":"posting"}\n{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}',
      "",
    ]);
    const outcome = await depositRun(makeRun(), NASTY, { replayed: false }, f.settings);
    expect(outcome).toMatchObject({ status: "deposited", depotId: "d43c2a89" });
    expect(f.scripts).toHaveLength(2);
    expect(f.scripts[0]).toContain("debunk-desk-depot-un-article");
    expect(f.scripts[1]).toContain("complete");
    expect(f.timeouts[0]).toBe((30 + 1800 + 120) * 1000);
    expect(JSON.parse(f.seen.payload!)).toEqual({
      texte_id: "t-123",
      jeton: "jeton-abc",
      verification: NASTY,
      pseudo: "eRom",
      credit: true,
    });
  });

  test("calls onHandoff on the handoff line", async () => {
    const f = await withFakePhi(['{"kind":"handoff"}\n{"kind":"handoff_timeout"}', ""]);
    let handoffs = 0;
    const outcome = await depositRun(makeRun(), "v", { replayed: false, onHandoff: () => void handoffs++ }, f.settings);
    expect(handoffs).toBe(1);
    expect(outcome).toMatchObject({ status: "awaiting_human", message: "main non rendue" });
  });

  test("gone is deposit_error", async () => {
    const f = await withFakePhi(['{"kind":"gone"}', ""]);
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(outcome).toMatchObject({ status: "deposit_error", message: "Space fermé dans Phi" });
  });

  test("error after posting is needs_check", async () => {
    const f = await withFakePhi(['{"kind":"posting"}\nphi-browser error: fetch failed', ""]);
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(outcome.status).toBe("needs_check");
  });

  test("error before posting is deposit_error", async () => {
    const f = await withFakePhi(["phi-browser error: no tab", ""]);
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(outcome.status).toBe("deposit_error");
  });

  test("the complete round still runs when the deposit round throws", async () => {
    const f = await withFakePhi([], { throwOnDeposit: true });
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(outcome).toMatchObject({ status: "deposit_error", message: "spawn failed" });
    expect(f.scripts).toHaveLength(2);
    expect(f.scripts[1]).toContain("complete");
  });

  test("payload lives outside runsDir and is removed after the round", async () => {
    const f = await withFakePhi(['{"kind":"response","status":200,"body":{"id_depot":"d1"}}', ""]);
    await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    // Présent pendant le round, en 0600, sous le dossier dédié (jamais sous runsDir).
    expect(JSON.parse(f.seen.payload!).jeton).toBe("jeton-abc");
    expect(f.seen.mode! & 0o777).toBe(0o600);
    expect(f.scripts[0]).toContain(JSON.stringify(join(f.dir, "un-article.json")));
    expect(f.dir.startsWith(CONFIG.runsDir)).toBe(false);
    expect(await readdir(f.dir)).toEqual([]);
  });

  test("payload is removed even when the deposit round throws", async () => {
    const f = await withFakePhi([], { throwOnDeposit: true });
    await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(f.seen.payload).toBeDefined();
    expect(await readdir(f.dir)).toEqual([]);
  });

  test("default payload directory is data/payloads, not runsDir", () => {
    expect(DEFAULT_PAYLOAD_DIR).toBe(join(CONFIG.dataDir, "payloads"));
    expect(DEFAULT_PAYLOAD_DIR.startsWith(CONFIG.runsDir)).toBe(false);
  });

  test("payload write failure is deposit_error", async () => {
    const f = await withFakePhi([]);
    const blocker = join(f.dir, "blocker");
    await writeFile(blocker, "x");
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, { ...f.settings, payloadDir: join(blocker, "sub") });
    expect(outcome.status).toBe("deposit_error");
    expect(outcome.message).toBeTruthy();
    expect(f.scripts).toHaveLength(0);
  });

  test("DESK_DRY_DEPOSIT=1 in the environment is a dry run without any setting", async () => {
    const f = await withFakePhi([]);
    const { dryDeposit: _dry, ...settings } = f.settings;
    const previous = process.env.DESK_DRY_DEPOSIT;
    process.env.DESK_DRY_DEPOSIT = "1";
    try {
      const outcome = await depositRun(makeRun(), "texte", { replayed: false }, settings);
      expect(outcome).toEqual({ status: "deposit_error", message: "dry run" });
      expect(f.scripts).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.DESK_DRY_DEPOSIT;
      else process.env.DESK_DRY_DEPOSIT = previous;
    }
  });

  test("without the variable and without the setting, the deposit round runs", async () => {
    const f = await withFakePhi(['{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}', ""]);
    const { dryDeposit: _dry, ...settings } = f.settings;
    const previous = process.env.DESK_DRY_DEPOSIT;
    delete process.env.DESK_DRY_DEPOSIT;
    try {
      const outcome = await depositRun(makeRun(), "texte", { replayed: false }, settings);
      expect(outcome.status).toBe("deposited");
      expect(f.scripts).toHaveLength(2);
    } finally {
      if (previous !== undefined) process.env.DESK_DRY_DEPOSIT = previous;
    }
  });

  describe("DESK_FORCE_HANDOFF", () => {
    const RESPONSE = '{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}';

    /** Dépose avec un faux Phi, puis rejoue le script de dépôt généré avec un jeton déjà présent : rend les étapes franchies. */
    async function stepsWith(env: string | undefined, forceHandoff?: boolean): Promise<string[]> {
      const f = await withFakePhi([RESPONSE, ""]);
      const { forceHandoff: _force, ...withoutSetting } = f.settings;
      const settings = forceHandoff === undefined ? withoutSetting : { ...withoutSetting, forceHandoff };
      const previous = process.env.DESK_FORCE_HANDOFF;
      if (env === undefined) delete process.env.DESK_FORCE_HANDOFF;
      else process.env.DESK_FORCE_HANDOFF = env;
      try {
        await depositRun(makeRun(), "texte", { replayed: false }, settings);
      } finally {
        if (previous === undefined) delete process.env.DESK_FORCE_HANDOFF;
        else process.env.DESK_FORCE_HANDOFF = previous;
      }
      const harness = await execute(f.scripts[0]!, { tokenWaits: [837], handoff: { owner: "agent" } });
      return harness.outputs().map((o) => String(o.kind));
    }

    test("the variable forces the handoff before any post, even with a token", async () => {
      expect(await stepsWith("1")).toEqual(["handoff", "posting", "response"]);
    });

    test("without the variable, a ready token posts without asking", async () => {
      expect(await stepsWith(undefined)).toEqual(["posting", "response"]);
    });

    test("an explicit setting wins over the variable", async () => {
      expect(await stepsWith("1", false)).toEqual(["posting", "response"]);
    });
  });

  test("the outcome carries the HTTP status of the site answer", async () => {
    const f = await withFakePhi(['{"kind":"response","status":425,"body":{"erreur":"trop tôt"}}', ""]);
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, f.settings);
    expect(outcome).toMatchObject({ status: "deposit_queued", httpStatus: 425 });
  });

  test("each round's full stdout is journaled per slug and timestamp, without jeton or payload (I4)", async () => {
    const f = await withFakePhi([
      '{"kind":"handoff"}\nbruit du runner\n{"kind":"posting"}\n{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}\njeton-abc et ' + NASTY,
      "complete: fermé",
    ]);
    await depositRun(makeRun(), NASTY, { replayed: false }, f.settings);
    const files = await readdir(f.logsDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^deposit-un-article-\d{4}-\d{2}-\d{2}T[\d-]+Z\.log$/);
    const text = await readFile(join(f.logsDir, files[0]!), "utf8");
    expect(text).toContain("bruit du runner");
    expect(text).toContain('"id_depot":"d43c2a89"');
    expect(text).toContain("complete: fermé");
    expect(text).toMatch(/\d{4}-\d{2}-\d{2}T[\d:.]+Z deposit round/);
    expect(text).toMatch(/\d{4}-\d{2}-\d{2}T[\d:.]+Z complete round/);
    expect(text).not.toContain("jeton-abc");
    expect(text).not.toContain("process.env.HOME");
  });

  test("a deposit round that throws is journaled, and so is a failed complete round (M6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deposit-test-"));
    const logsDir = await mkdtemp(join(tmpdir(), "deposit-logs-"));
    let round = 0;
    const runPhi = async () => {
      if (round++ === 0) return { exitCode: 0, stdout: '{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}' };
      throw new Error("runner introuvable");
    };
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, { payloadDir: dir, logsDir, runPhi, dryDeposit: false });
    expect(outcome.status).toBe("deposited"); // la fermeture reste un nettoyage, jamais un résultat
    const [name] = await readdir(logsDir);
    const text = await readFile(join(logsDir, name!), "utf8");
    expect(text).toContain("complete round FAILED");
    expect(text).toContain("runner introuvable");
  });

  test("a journal that cannot be written never changes the outcome", async () => {
    const f = await withFakePhi(['{"kind":"response","status":200,"body":{"id_depot":"d43c2a89"}}', ""]);
    const blocker = join(f.dir, "not-a-dir");
    await writeFile(blocker, "x");
    const outcome = await depositRun(makeRun(), "v", { replayed: false }, { ...f.settings, logsDir: join(blocker, "sub") });
    expect(outcome.status).toBe("deposited");
  });

  test("maps the site response with replayed and attempts", async () => {
    const f = await withFakePhi(['{"kind":"response","status":409,"body":{"erreur":"déjà"}}', ""]);
    const outcome = await depositRun(makeRun(), "v", { replayed: true }, f.settings);
    expect(outcome.status).toBe("needs_check");
  });
});
