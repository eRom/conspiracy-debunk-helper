import index from "../web/index.html";
import { isAlive, launchDetached, stopRun } from "./agents.ts";
import { runAudit } from "./audit.ts";
import { CONFIG } from "./config.ts";
import { depositRun } from "./deposit.ts";
import { LaunchError, Orchestrator, type DeskEvent } from "./orchestrator.ts";

/** Les seules méthodes de l'orchestrateur que les routes appellent (les tests fournissent un faux). */
export type DeskApi = Pick<
  Orchestrator,
  | "snapshot"
  | "draw"
  | "launch"
  | "relaunch"
  | "stop"
  | "depositAnyway"
  | "retryDeposit"
  | "resumeQueue"
  | "progress"
  | "verificationPath"
>;

export type EventBus = {
  emit: (event: DeskEvent) => void;
  subscribe: (listener: (event: DeskEvent) => void) => () => void;
  size: () => number;
};

/** Diffusion des événements vers les flux SSE ouverts ; un abonné défaillant n'empêche pas les autres. */
export function createEventBus(): EventBus {
  const listeners = new Set<(event: DeskEvent) => void>();
  return {
    emit(event) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          listeners.delete(listener);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    size: () => listeners.size,
  };
}

const SLUG = /^[a-z0-9-]+$/;
const PING_MS = 15_000;
const RUN_ACTIONS = new Set(["relaunch", "stop", "deposit-anyway", "retry-deposit"]);

const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (status: number, error: string) => json({ error }, status);
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Traduit une erreur de l'orchestrateur : refus de lancement 400, run inconnu 404, état incompatible 409. */
function errorResponse(e: unknown): Response {
  const message = errorMessage(e);
  if (e instanceof LaunchError) return fail(400, message);
  if (/^unknown run /.test(message)) return fail(404, message);
  return fail(409, message);
}

function sseResponse(orch: DeskApi, bus: EventBus): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup(); // flux déjà fermé côté client
        }
      };
      const unsubscribe = bus.subscribe((event) => send("data: " + JSON.stringify(event) + "\n\n"));
      const ping = setInterval(() => send(": ping\n\n"), PING_MS);
      cleanup = () => {
        clearInterval(ping);
        unsubscribe();
      };
      send("data: " + JSON.stringify({ type: "snapshot", snapshot: orch.snapshot() } satisfies DeskEvent) + "\n\n");
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  });
}

async function launchRoute(orch: DeskApi, req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "corps JSON invalide");
  }
  const { textId, agentId } = (body ?? {}) as { textId?: unknown; agentId?: unknown };
  if (typeof textId !== "string" || textId === "" || typeof agentId !== "string" || agentId === "") {
    return fail(400, "textId et agentId sont requis");
  }
  try {
    return json({ run: await orch.launch(textId, agentId) });
  } catch (e) {
    return errorResponse(e);
  }
}

async function runRoute(orch: DeskApi, req: Request, slug: string, action: string): Promise<Response> {
  if (action === "verification" || action === "progress") {
    if (req.method !== "GET") return fail(405, "méthode non autorisée");
    if (action === "progress") {
      const events = orch.progress(slug);
      const known = events.length > 0 || orch.snapshot().rows.some((row) => row.folder.replace(/\/+$/, "") === "articles/" + slug);
      return known ? json(events) : fail(404, "run inconnu : " + slug);
    }
    const path = orch.verificationPath(slug);
    if (!path) return fail(404, "aucune VERIFICATION.md pour " + slug);
    return new Response(Bun.file(path), { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (!RUN_ACTIONS.has(action)) return fail(404, "route inconnue");
  if (req.method !== "POST") return fail(405, "méthode non autorisée");
  try {
    if (action === "relaunch") await orch.relaunch(slug);
    else if (action === "stop") await orch.stop(slug);
    else if (action === "deposit-anyway") await orch.depositAnyway(slug);
    else await orch.retryDeposit(slug);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

export function createServer(
  orch: DeskApi,
  opts: { port: number; hostname: "127.0.0.1" },
  bus: EventBus = createEventBus(),
) {
  const server = Bun.serve({
    port: opts.port,
    hostname: opts.hostname,
    idleTimeout: 0, // le flux SSE reste ouvert sans limite ; les pings évitent les coupures intermédiaires
    routes: { "/": index },
    async fetch(req) {
      // Un site tiers (CSRF) ou un nom DNS rebindé ne doit pas pouvoir piloter l'app : le dépôt est public.
      const allowedHosts = ["127.0.0.1:" + server.port, "localhost:" + server.port];
      const host = req.headers.get("host") ?? "";
      const origin = req.headers.get("origin");
      if (!allowedHosts.includes(host) || (origin !== null && !allowedHosts.some((h) => origin === "http://" + h))) {
        return fail(403, "origine refusée");
      }

      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/api/snapshot" && req.method === "GET") return json(orch.snapshot());
      if (path === "/api/events" && req.method === "GET") return sseResponse(orch, bus);

      if (req.method === "POST") {
        if (path === "/api/draw") {
          try {
            return json({ draw: await orch.draw() });
          } catch (e) {
            return fail(502, errorMessage(e));
          }
        }
        if (path === "/api/launch") return launchRoute(orch, req);
        if (path === "/api/queue/resume") {
          orch.resumeQueue();
          return json({ ok: true });
        }
      }

      const match = /^\/api\/runs\/([^/]+)\/([a-z-]+)$/.exec(path);
      if (match) {
        // Contrôle avant tout accès au système de fichiers : pas de traversée de chemin.
        const slug = decodeURIComponent(match[1]!);
        if (!SLUG.test(slug)) return fail(400, "slug invalide");
        return runRoute(orch, req, slug, match[2]!);
      }
      return fail(404, "route inconnue");
    },
  });
  return server;
}

/** Point d'entrée réel : orchestrateur câblé sur les vraies dépendances, tick et relecture du site programmés. */
async function main() {
  const bus = createEventBus();
  const orch = new Orchestrator({
    root: CONFIG.projectRoot,
    runsDir: CONFIG.runsDir,
    now: Date.now,
    fetchImpl: fetch,
    launch: launchDetached,
    isAlive,
    stop: stopRun,
    audit: (slug) => runAudit(CONFIG.projectRoot, slug),
    deposit: (run, verification, depositOpts) => depositRun(run, verification, depositOpts),
    emit: bus.emit,
  });
  await orch.reconcile();
  await orch.refreshPublished();
  const guarded = (label: string, job: () => Promise<void>) => () => {
    job().catch((e) => console.error(label + " failed: " + errorMessage(e)));
  };
  setInterval(guarded("tick", () => orch.tick()), CONFIG.tickMs);
  setInterval(guarded("refreshPublished", () => orch.refreshPublished()), CONFIG.publishedRefreshMs);
  const server = createServer(orch, { port: CONFIG.port, hostname: "127.0.0.1" }, bus);
  console.log("Debunk Desk : http://127.0.0.1:" + server.port);
}

if (import.meta.main) await main();
