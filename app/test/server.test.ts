import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, createServer, startDesk, trashPaths, type DeskApi } from "../src/server.ts";
import { InvalidInputError, InvalidStateError, LaunchError, Orchestrator, UnknownRunError, type DeskEvent, type DeskSnapshot } from "../src/orchestrator.ts";
import { saveRun, type RunRecord } from "../src/runs.ts";

const snapshot: DeskSnapshot = {
  site: { total: 10, deposes: 2, restants: 8 },
  mine: { deposited: 1, published: 0 },
  draw: null,
  running: [],
  rows: [{ title: "Un titre", folder: "articles/un-titre/", date: "29-11-2026", depotId: "NA", depotStatus: "todo", agentLabel: "x", published: false }],
  queuePaused: false,
  quota: { used: 0, limit: 50 },
  agents: [],
};

/** Orchestrateur factice : seules les méthodes que les routes appellent, avec un journal des appels. */
function fakeOrchestrator() {
  const calls: string[] = [];
  const unknown = (slug: string) => {
    if (slug !== "known-run") throw new UnknownRunError(slug);
  };
  const orch: DeskApi = {
    snapshot: () => snapshot,
    draw: async () => {
      calls.push("draw");
      return { finished: true };
    },
    launch: async (textId, agentId) => {
      calls.push("launch " + textId + " " + agentId);
      if (agentId !== "good-agent") throw new LaunchError("agent inconnu : " + agentId);
      return { slug: "un-titre" } as never;
    },
    relaunch: async (slug) => {
      unknown(slug);
      calls.push("relaunch " + slug);
      return { slug } as never;
    },
    stop: async (slug) => {
      unknown(slug);
      calls.push("stop " + slug);
    },
    depositAnyway: async (slug) => {
      unknown(slug);
      if (slug === "known-run") throw new InvalidStateError("le run known-run n'est pas en audit incomplet");
    },
    retryDeposit: async (slug) => {
      unknown(slug);
      calls.push("retry " + slug);
    },
    abandon: async (slug) => {
      if (slug === "ghost-run") throw new UnknownRunError(slug);
      if (slug === "known-run") throw new InvalidStateError("le run known-run ne peut pas être abandonné depuis le statut « running »");
      calls.push("abandon " + slug);
    },
    recordDepotId: async (slug, depotId) => {
      if (slug === "busy-run") throw new InvalidStateError("le dépôt de busy-run est en cours");
      unknown(slug);
      calls.push("depot-id " + slug + " " + depotId);
    },
    resumeQueue: async () => {
      calls.push("resume");
    },
    progress: (slug) => (slug === "known-run" ? [{ kind: "text", text: "bonjour" } as never] : []),
    verificationPath: (slug) => (slug === "known-run" ? VERIFICATION : null),
  };
  return { orch, calls };
}

const VERIFICATION = new URL("./fixtures/DEPOT.md", import.meta.url).pathname;

const servers: Array<{ stop: (force?: boolean) => unknown }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
});

function start(orch: DeskApi, bus = createEventBus(), publicOrigin?: string) {
  const server = createServer(orch, { port: 0, hostname: "127.0.0.1", publicOrigin }, bus);
  servers.push(server);
  return { server, bus, base: "http://127.0.0.1:" + server.port };
}

const post = (url: string, body?: unknown) =>
  fetch(url, { method: "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });

describe("api", () => {
  test("launch with unknown agent is 400", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await post(base + "/api/launch", { textId: "t1", agentId: "nope" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "agent inconnu : nope" });
    expect(calls).toEqual(["launch t1 nope"]);
  });

  test("launch rejects a malformed body with 400 without calling the orchestrator", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const notJson = await fetch(base + "/api/launch", { method: "POST", body: "{pas du json" });
    expect(notJson.status).toBe(400);
    const missing = await post(base + "/api/launch", { textId: "t1" });
    expect(missing.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("launch with a good agent answers the run", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await post(base + "/api/launch", { textId: "t1", agentId: "good-agent" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ run: { slug: "un-titre" } });
  });

  test("unknown slug is 404", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    for (const action of ["relaunch", "stop", "deposit-anyway", "retry-deposit"]) {
      const res = await post(base + "/api/runs/ghost-run/" + action);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toContain("ghost-run");
    }
    expect((await fetch(base + "/api/runs/ghost-run/verification")).status).toBe(404);
    expect((await fetch(base + "/api/runs/ghost-run/progress")).status).toBe(404);
  });

  test("a refused state change is 409", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await post(base + "/api/runs/known-run/deposit-anyway");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("le run known-run n'est pas en audit incomplet");
  });

  test("depot-id answers 400 on a bad body and never calls the orchestrator", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const url = base + "/api/runs/known-run/depot-id";
    expect((await fetch(url, { method: "POST", body: "{pas du json" })).status).toBe(400);
    for (const body of [{}, { depotId: 12345678 }, { depotId: null }, { depotId: "abc" }, { depotId: "ab cd" }, { depotId: "ab|cd" }, { depotId: "   " }, { depotId: "a".repeat(65) }]) {
      const res = await post(url, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
    expect(calls).toEqual([]);
  });

  test("depot-id is 404 on an unknown run and 409 when the run refuses", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const unknown = await post(base + "/api/runs/ghost-run/depot-id", { depotId: "Xy12Ab34" });
    expect(unknown.status).toBe(404);
    const busy = await post(base + "/api/runs/busy-run/depot-id", { depotId: "Xy12Ab34" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "le dépôt de busy-run est en cours" });
    expect(calls).toEqual([]);
  });

  test("depot-id gives the orchestrator the trimmed id", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await post(base + "/api/runs/known-run/depot-id", { depotId: "  Xy12Ab34 " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls).toEqual(["depot-id known-run Xy12Ab34"]);
    expect((await fetch(base + "/api/runs/known-run/depot-id")).status).toBe(405);
  });

  test("an invalid input error raised by the orchestrator is a 400", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start({ ...orch, recordDepotId: async () => { throw new InvalidInputError("numéro refusé"); } });
    const res = await post(base + "/api/runs/known-run/depot-id", { depotId: "Xy12Ab34" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "numéro refusé" });
  });

  test("slug that is not a-z0-9- is 400 before anything is read", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    for (const bad of ["..%2F..%2FPROTOCOLE", "UPPER", "a_b", "a%20b", "a.b", "%E0%A4%A", "%"]) {
      const res = await fetch(base + "/api/runs/" + bad + "/verification");
      expect(res.status).toBe(400);
    }
    expect((await post(base + "/api/runs/Bad_Slug/stop")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("known slug routes call the orchestrator", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    expect((await post(base + "/api/runs/known-run/relaunch")).status).toBe(200);
    expect((await post(base + "/api/runs/known-run/stop")).status).toBe(200);
    expect((await post(base + "/api/runs/known-run/retry-deposit")).status).toBe(200);
    expect((await post(base + "/api/queue/resume")).status).toBe(200);
    expect((await post(base + "/api/draw")).status).toBe(200);
    expect(calls).toEqual(["relaunch known-run", "stop known-run", "retry known-run", "resume", "draw"]);
  });

  test("snapshot, progress and verification (text/plain)", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    expect(await (await fetch(base + "/api/snapshot")).json()).toEqual(snapshot);
    expect(await (await fetch(base + "/api/runs/known-run/progress")).json()).toEqual([{ kind: "text", text: "bonjour" }]);
    // un run présent dans le snapshot mais sans événement : liste vide, pas 404
    expect(await (await fetch(base + "/api/runs/un-titre/progress")).json()).toEqual([]);
    const v = await fetch(base + "/api/runs/known-run/verification");
    expect(v.status).toBe(200);
    expect(v.headers.get("content-type")).toContain("text/plain");
    expect(await v.text()).toBe(await Bun.file(VERIFICATION).text());
  });

  test("unknown route is a JSON 404", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await fetch(base + "/api/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "route inconnue" });
  });

  test("a foreign Origin or Host is refused (403)", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const crossSite = await fetch(base + "/api/draw", { method: "POST", headers: { origin: "https://evil.example" } });
    expect(crossSite.status).toBe(403);
    const rebinding = await fetch(base + "/api/snapshot", { headers: { host: "evil.example" } });
    expect(rebinding.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test("a same-origin POST from 127.0.0.1 or localhost is accepted", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { server, base } = start(orch);
    const viaIp = await fetch(base + "/api/draw", { method: "POST", headers: { origin: "http://127.0.0.1:" + server.port } });
    expect(viaIp.status).toBe(200);
    const viaName = await fetch(base + "/api/draw", {
      method: "POST",
      headers: { host: "localhost:" + server.port, origin: "http://localhost:" + server.port },
    });
    expect(viaName.status).toBe(200);
    expect(calls).toEqual(["draw", "draw"]);
  });

  test("the public tailnet origin is accepted, and only that exact name", async () => {
    const { orch, calls } = fakeOrchestrator();
    const publicOrigin = "https://forge.example.ts.net:8457";
    const { base } = start(orch, createEventBus(), publicOrigin);
    const viaTailnet = await fetch(base + "/api/draw", {
      method: "POST",
      headers: { host: "forge.example.ts.net:8457", origin: publicOrigin },
    });
    expect(viaTailnet.status).toBe(200);
    const page = await fetch(base + "/", { headers: { host: "forge.example.ts.net:8457" } });
    expect(page.status).toBe(200);
    const otherPort = await fetch(base + "/api/snapshot", { headers: { host: "forge.example.ts.net:8458" } });
    expect(otherPort.status).toBe(403);
    const plainHttp = await fetch(base + "/api/draw", {
      method: "POST",
      headers: { host: "forge.example.ts.net:8457", origin: "http://forge.example.ts.net:8457" },
    });
    expect(plainHttp.status).toBe(403);
    const crossSite = await fetch(base + "/api/draw", {
      method: "POST",
      headers: { host: "forge.example.ts.net:8457", origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    expect(calls).toEqual(["draw"]);
  });

  test("under the public name, the page and its script load, without source maps or local paths", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch, createEventBus(), "https://forge.example.ts.net:8457");
    const headers = { host: "forge.example.ts.net:8457" };
    const page = await fetch(base + "/", { headers });
    expect(page.status).toBe(200);
    const html = await page.text();
    const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
    expect(script).toBeDefined();
    const js = await fetch(new URL(script!, base + "/").href, { headers });
    expect(js.status).toBe(200);
    const code = await js.text();
    expect(code).not.toContain("sourceMappingURL");
    expect(html + code).not.toContain("/Users/");
  });

  test("without a public origin, the tailnet name is refused", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await fetch(base + "/api/snapshot", { headers: { host: "forge.example.ts.net:8457" } });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test("abandon is 404 on an unknown run, 409 when refused, 200 when it goes through, and 500 when trashing fails", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const unknownRun = await post(base + "/api/runs/ghost-run/abandon");
    expect(unknownRun.status).toBe(404);
    const refused = await post(base + "/api/runs/known-run/abandon");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("abandonné");
    expect(calls).toEqual([]);
    const done = await post(base + "/api/runs/failed-run/abandon");
    expect(done.status).toBe(200);
    expect(calls).toEqual(["abandon failed-run"]);
    orch.abandon = async () => {
      throw new Error("corbeille impossible (code 1) : boom");
    };
    const broken = await post(base + "/api/runs/failed-run/abandon");
    expect(broken.status).toBe(500);
    expect(((await broken.json()) as { error: string }).error).toContain("boom");
    expect((await fetch(base + "/api/runs/failed-run/abandon")).status).toBe(405);
  });

  test("abandon sits behind the Host and Origin guard", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    const crossSite = await fetch(base + "/api/runs/failed-run/abandon", { method: "POST", headers: { origin: "https://evil.example" } });
    expect(crossSite.status).toBe(403);
    const rebinding = await fetch(base + "/api/runs/failed-run/abandon", { method: "POST", headers: { host: "evil.example" } });
    expect(rebinding.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test("an unexpected orchestrator error is a 500, not a 409", async () => {
    const { orch } = fakeOrchestrator();
    orch.stop = async () => {
      throw new Error("disque plein");
    };
    const { base } = start(orch);
    const res = await post(base + "/api/runs/known-run/stop");
    expect(res.status).toBe(500);
  });

  test("GET / serves the html page", async () => {
    const { orch } = fakeOrchestrator();
    const { base } = start(orch);
    const res = await fetch(base + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Conspiracy Debunk");
  });
});

describe("server", () => {
  test("server binds localhost only", () => {
    const { orch } = fakeOrchestrator();
    const { server } = start(orch);
    expect(server.hostname).toBe("127.0.0.1");
    expect(server.port).toBeGreaterThan(0);
  });
});

/** Lit les trames SSE déjà arrivées jusqu'à en avoir `count`. */
async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>, count: number): Promise<string[]> {
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: string[] = [];
  while (frames.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      frames.push(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
    }
  }
  return frames;
}

describe("trashPaths", () => {
  async function fakeBin(script: string) {
    const dir = await mkdtemp(join(tmpdir(), "desk-trash-"));
    const bin = join(dir, "fake-trash");
    await writeFile(bin, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
    return { dir, bin };
  }

  test("hands every path to the binary as its own argument", async () => {
    const { dir, bin } = await fakeBin('for a in "$@"; do echo "$a" >> "$(dirname "$0")/args.txt"; done');
    await trashPaths(bin, ["/a b/one", "/two"]);
    expect((await readFile(join(dir, "args.txt"), "utf8")).split("\n").filter(Boolean)).toEqual(["/a b/one", "/two"]);
  });

  test("rejects with the binary output when it fails", async () => {
    const { bin } = await fakeBin("echo 'permission refusée' >&2; exit 1");
    await expect(trashPaths(bin, ["/x"])).rejects.toThrow("permission refusée");
  });
});

describe("events", () => {
  test("events stream starts with a snapshot, then relays each event", async () => {
    const { orch } = fakeOrchestrator();
    const { base, bus } = start(orch);
    const res = await fetch(base + "/api/events");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();

    const [first] = await readFrames(reader, 1);
    expect(first!.startsWith("data: ")).toBe(true);
    expect(JSON.parse(first!.slice(6))).toEqual({ type: "snapshot", snapshot });

    const event: DeskEvent = { type: "progress", slug: "known-run", event: { kind: "text", text: "salut" } as never };
    bus.emit(event);
    const [second] = await readFrames(reader, 1);
    expect(JSON.parse(second!.slice(6))).toEqual(event);
    await reader.cancel();
  });

  test("a closed client is unsubscribed", async () => {
    const { orch } = fakeOrchestrator();
    const { base, bus } = start(orch);
    const res = await fetch(base + "/api/events");
    const reader = res.body!.getReader();
    await readFrames(reader, 1);
    expect(bus.size()).toBe(1);
    await reader.cancel();
    for (let i = 0; i < 50 && bus.size() > 0; i++) await Bun.sleep(20);
    expect(bus.size()).toBe(0);
  });

  test("the bus survives a throwing subscriber", () => {
    const bus = createEventBus();
    const seen: DeskEvent[] = [];
    bus.subscribe(() => {
      throw new Error("connexion fermée");
    });
    bus.subscribe((e) => seen.push(e));
    const event: DeskEvent = { type: "snapshot", snapshot };
    expect(() => bus.emit(event)).not.toThrow();
    expect(seen).toEqual([event]);
  });
});


function realOrchestratorOn(root: string, deposits: string[]) {
  const runsDir = join(root, "runs");
  const bus = createEventBus();
  const orch = new Orchestrator({
    root,
    runsDir,
    now: Date.now,
    fetchImpl: (async () => new Response("down", { status: 503 })) as typeof fetch,
    launch: () => 1,
    isAlive: () => false,
    stop: () => {},
    audit: async () => ({ exitCode: 0, output: "OK", errors: [], warnings: [], quoteCheckSkipped: false }),
    trash: async () => {},
    deposit: async (run) => {
      deposits.push(run.slug);
      return { status: "deposited", depotId: "abcd1234" };
    },
    emit: bus.emit,
  });
  return { orch, bus, runsDir };
}

const queuedRun = (slug: string): RunRecord => ({
  slug,
  folder: "articles/" + slug + "/",
  textId: "T-" + slug,
  jeton: "j",
  drawnAt: 1,
  title: slug,
  url: "https://example.org/" + slug,
  date: null,
  agentId: "claude-opus-medium",
  delaiMinS: 0,
  logPath: "/nonexistent.log",
  exitPath: "/nonexistent.exit",
  startedAt: 1,
  status: "deposit_queued",
  depositInFlight: true,
  verificationHash: "x",
  auditAttempts: 0,
  depositAttempts: 1,
  history: [{ at: 1, status: "deposit_queued" }],
});

describe("startDesk (I1)", () => {
  test("a busy port fails before reconcile: no run is touched, nothing is deposited", async () => {
    const root = await mkdtemp(join(tmpdir(), "desk-start-"));
    await writeFile(join(root, "DEPOT.md"), "| titre | dossier | date | depot_id | status |\n| - | - | - | - | - |\n");
    const deposits: string[] = [];
    const { orch, runsDir } = realOrchestratorOn(root, deposits);
    await saveRun(runsDir, queuedRun("queued-run"));
    const before = await readFile(join(runsDir, "queued-run.json"), "utf8");

    const blocker = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("occupé") });
    try {
      await expect(startDesk(orch, { port: blocker.port!, tickMs: 5, publishedRefreshMs: 5 })).rejects.toThrow();
      await Bun.sleep(40); // aucun minuteur ne doit être resté en route
      expect(deposits).toEqual([]);
      expect(await readFile(join(runsDir, "queued-run.json"), "utf8")).toBe(before);
    } finally {
      blocker.stop(true);
    }
  });

  test("the API answers 503 until reconcile is done, then works", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { orch, calls } = fakeOrchestrator();
    const runtime = Object.assign(orch, {
      reconcile: async () => {
        await gate;
      },
      refreshPublished: async () => {},
      tick: async () => {},
    });
    let base = "";
    const starting = startDesk(runtime, {
      port: 0,
      tickMs: 60_000,
      publishedRefreshMs: 60_000,
      onListening: (server) => {
        servers.push(server);
        base = "http://127.0.0.1:" + server.port;
      },
    });
    for (let i = 0; i < 100 && base === ""; i++) await Bun.sleep(5);
    expect(base).not.toBe("");
    expect((await post(base + "/api/draw")).status).toBe(503); // le port est lié, la reprise n'est pas finie
    expect(calls).toEqual([]);
    release();
    const desk = await starting;
    expect((await post(base + "/api/draw")).status).toBe(200);
    expect(calls).toEqual(["draw"]);
    desk.stop();
  });

  test("the public origin given to startDesk reaches the guard", async () => {
    const { orch, calls } = fakeOrchestrator();
    const runtime = Object.assign(orch, { reconcile: async () => {}, refreshPublished: async () => {}, tick: async () => {} });
    const desk = await startDesk(runtime, {
      port: 0,
      tickMs: 60_000,
      publishedRefreshMs: 60_000,
      publicOrigin: "https://forge.example.ts.net:8457",
      onListening: (server) => servers.push(server),
    });
    const res = await fetch("http://127.0.0.1:" + desk.server.port + "/api/draw", {
      method: "POST",
      headers: { host: "forge.example.ts.net:8457", origin: "https://forge.example.ts.net:8457" },
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual(["draw"]);
    desk.stop();
  });

  test("not-ready state is a 503 on /api/*", async () => {
    const { orch, calls } = fakeOrchestrator();
    const server = createServer(orch, { port: 0, hostname: "127.0.0.1", isReady: () => false });
    servers.push(server);
    const base = "http://127.0.0.1:" + server.port;
    expect((await post(base + "/api/draw")).status).toBe(503);
    expect((await fetch(base + "/api/snapshot")).status).toBe(503);
    expect(calls).toEqual([]);
  });
});
