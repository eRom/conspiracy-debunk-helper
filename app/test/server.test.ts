import { afterEach, describe, expect, test } from "bun:test";
import { createEventBus, createServer, type DeskApi } from "../src/server.ts";
import { LaunchError, type DeskEvent, type DeskSnapshot } from "../src/orchestrator.ts";

const snapshot: DeskSnapshot = {
  site: { total: 10, deposes: 2, restants: 8 },
  mine: { deposited: 1, published: 0 },
  draw: null,
  running: [],
  rows: [{ title: "Un titre", folder: "articles/un-titre/", date: "29-11-2026", depotId: "NA", depotStatus: "todo", agentLabel: "x", published: false }],
  queuePaused: false,
  agents: [],
};

/** Orchestrateur factice : seules les méthodes que les routes appellent, avec un journal des appels. */
function fakeOrchestrator() {
  const calls: string[] = [];
  const unknown = (slug: string) => {
    if (slug !== "known-run") throw new Error("unknown run " + slug);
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
      if (slug === "known-run") throw new Error("run known-run is not audit_incomplete");
    },
    retryDeposit: async (slug) => {
      unknown(slug);
      calls.push("retry " + slug);
    },
    resumeQueue: () => {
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

function start(orch: DeskApi, bus = createEventBus()) {
  const server = createServer(orch, { port: 0, hostname: "127.0.0.1" }, bus);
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
    expect(((await res.json()) as { error: string }).error).toContain("audit_incomplete");
  });

  test("slug that is not a-z0-9- is 400 before anything is read", async () => {
    const { orch, calls } = fakeOrchestrator();
    const { base } = start(orch);
    for (const bad of ["..%2F..%2FPROTOCOLE", "UPPER", "a_b", "a%20b", "a.b"]) {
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
