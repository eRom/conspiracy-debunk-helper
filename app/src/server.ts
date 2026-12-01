import index from "../web/index.html";
import { isAlive, launchDetached, stopRun } from "./agents.ts";
import { runAudit } from "./audit.ts";
import { CONFIG, resolvePort, resolvePublicOrigin } from "./config.ts";
import { depositRun } from "./deposit.ts";
import { DEPOT_ID_PATTERN } from "./depot-id.ts";
import { createJournal } from "./journal.ts";
import { InvalidInputError, InvalidStateError, LaunchError, Orchestrator, UnknownRunError, type DeskEvent } from "./orchestrator.ts";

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
  | "abandon"
  | "recordDepotId"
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
const RUN_ACTIONS = new Set(["relaunch", "stop", "deposit-anyway", "retry-deposit", "abandon"]);

const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (status: number, error: string) => json({ error }, status);
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Traduit une erreur de l'orchestrateur par sa classe : refus de lancement ou entrée invalide 400, run inconnu 404, état incompatible 409, le reste 500. */
function errorResponse(e: unknown): Response {
  const message = errorMessage(e);
  if (e instanceof LaunchError || e instanceof InvalidInputError) return fail(400, message);
  if (e instanceof UnknownRunError) return fail(404, message);
  if (e instanceof InvalidStateError) return fail(409, message);
  return fail(500, message);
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

async function depotIdRoute(orch: DeskApi, req: Request, slug: string): Promise<Response> {
  if (req.method !== "POST") return fail(405, "méthode non autorisée");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "corps JSON invalide");
  }
  const { depotId } = (body ?? {}) as { depotId?: unknown };
  if (typeof depotId !== "string") return fail(400, "depotId est requis");
  const id = depotId.trim();
  if (!DEPOT_ID_PATTERN.test(id)) return fail(400, "numéro de dépôt invalide : 4 à 64 lettres ou chiffres");
  try {
    await orch.recordDepotId(slug, id);
    return json({ ok: true });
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
  if (action === "depot-id") return depotIdRoute(orch, req, slug);
  if (!RUN_ACTIONS.has(action)) return fail(404, "route inconnue");
  if (req.method !== "POST") return fail(405, "méthode non autorisée");
  try {
    if (action === "relaunch") await orch.relaunch(slug);
    else if (action === "stop") await orch.stop(slug);
    else if (action === "deposit-anyway") await orch.depositAnyway(slug);
    else if (action === "abandon") await orch.abandon(slug);
    else await orch.retryDeposit(slug);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

export function createServer(
  orch: DeskApi,
  // isReady : tant qu'il rend false, l'API répond 503 (la reprise des runs n'est pas terminée).
  // publicOrigin : seule origine admise en plus de localhost (l'URL `tailscale serve`), déjà validée par resolvePublicOrigin.
  opts: { port: number; hostname: "127.0.0.1"; isReady?: () => boolean; publicOrigin?: string | null },
  bus: EventBus = createEventBus(),
) {
  const server = Bun.serve({
    port: opts.port,
    hostname: opts.hostname,
    // Mode production : le serveur de dev de Bun refusait la page pour tout Host étranger (« Host header does not
    // match the dev server »), ce qui bloque `tailscale serve`. Sans lui, la page est servie à tout Host : elle reste
    // statique, minifiée et sans source map ; l'API est sous la garde Host/Origin ci-dessous.
    // Contrepartie : une modification de web/ demande un redémarrage du serveur.
    development: false,
    idleTimeout: 0, // le flux SSE reste ouvert sans limite ; les pings évitent les coupures intermédiaires
    routes: { "/": index },
    async fetch(req) {
      // Un site tiers (CSRF) ou un nom DNS rebindé ne doit pas pouvoir piloter l'app : le dépôt est public.
      // Le proxy `tailscale serve` transmet le Host d'origine : l'URL publique est admise par son nom exact, rien d'autre.
      const localHosts = ["127.0.0.1:" + server.port, "localhost:" + server.port];
      const allowedHosts = [...localHosts];
      const allowedOrigins = localHosts.map((h) => "http://" + h);
      if (opts.publicOrigin) {
        allowedHosts.push(new URL(opts.publicOrigin).host);
        allowedOrigins.push(opts.publicOrigin);
      }
      const host = req.headers.get("host") ?? "";
      const origin = req.headers.get("origin");
      if (!allowedHosts.includes(host) || (origin !== null && !allowedOrigins.includes(origin))) {
        return fail(403, "origine refusée");
      }

      const url = new URL(req.url);
      const path = url.pathname;
      if (path.startsWith("/api/") && opts.isReady && !opts.isReady()) return fail(503, "démarrage en cours");

      if (path === "/api/snapshot" && req.method === "GET") return json(orch.snapshot());
      if (path === "/api/events" && req.method === "GET") return sseResponse(orch, bus);

      if (req.method === "POST") {
        if (path === "/api/draw") {
          try {
            return json({ draw: await orch.draw() });
          } catch (e) {
            if (e instanceof LaunchError) return errorResponse(e);
            return fail(502, errorMessage(e));
          }
        }
        if (path === "/api/launch") return launchRoute(orch, req);
        if (path === "/api/queue/resume") {
          await orch.resumeQueue();
          return json({ ok: true });
        }
      }

      const match = /^\/api\/runs\/([^/]+)\/([a-z-]+)$/.exec(path);
      if (match) {
        // Contrôle avant tout accès au système de fichiers : pas de traversée de chemin.
        let slug: string;
        try {
          slug = decodeURIComponent(match[1]!);
        } catch {
          return fail(400, "slug invalide"); // séquence % mal formée
        }
        if (!SLUG.test(slug)) return fail(400, "slug invalide");
        return runRoute(orch, req, slug, match[2]!);
      }
      return fail(404, "route inconnue");
    },
  });
  return server;
}

/** Ce que le démarrage demande à l'orchestrateur, en plus des routes. */
export type DeskRuntime = DeskApi & Pick<Orchestrator, "reconcile" | "refreshPublished" | "tick">;

/**
 * Démarre le poste : le port est lié EN PREMIER. Si la liaison échoue (un autre exemplaire tourne),
 * l'erreur remonte sans que la reprise des runs, la file de dépôt ni aucun minuteur n'aient été touchés :
 * un second `bun start` ne doit jamais rejouer les dépôts du premier. L'API répond 503 jusqu'à la fin de la reprise.
 */
export async function startDesk(
  orch: DeskRuntime,
  opts: {
    port: number;
    tickMs: number;
    publishedRefreshMs: number;
    publicOrigin?: string | null;
    onListening?: (server: ReturnType<typeof createServer>) => void;
  },
  bus: EventBus = createEventBus(),
) {
  let ready = false;
  const server = createServer(orch, { port: opts.port, hostname: "127.0.0.1", isReady: () => ready, publicOrigin: opts.publicOrigin }, bus);
  opts.onListening?.(server);
  try {
    await orch.reconcile();
    await orch.refreshPublished();
  } catch (e) {
    server.stop(true);
    throw e;
  }
  ready = true;
  const guarded = (label: string, job: () => Promise<void>) => () => {
    job().catch((e) => console.error(label + " failed: " + errorMessage(e)));
  };
  const timers = [
    setInterval(guarded("tick", () => orch.tick()), opts.tickMs),
    setInterval(guarded("refreshPublished", () => orch.refreshPublished()), opts.publishedRefreshMs),
  ];
  return {
    server,
    stop() {
      for (const timer of timers) clearInterval(timer);
      server.stop(true);
    },
  };
}

/** Met les chemins à la corbeille du système avec la commande `trash` ; rejette avec sa sortie si elle échoue. */
export async function trashPaths(bin: string, paths: string[]): Promise<void> {
  const proc = Bun.spawn([bin, ...paths], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error("corbeille impossible (code " + code + ") : " + (err + out).trim());
}

/** Point d'entrée réel : orchestrateur câblé sur les vraies dépendances, tick et relecture du site programmés. */
async function main() {
  const bus = createEventBus();
  const journal = createJournal(CONFIG.logsDir);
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
    trash: (paths) => trashPaths(CONFIG.bins.trash, paths),
    logsDir: CONFIG.logsDir,
    emit: bus.emit,
    log: journal,
  });
  try {
    const publicOrigin = resolvePublicOrigin(process.env.DESK_PUBLIC_ORIGIN);
    if (process.env.DESK_PUBLIC_ORIGIN !== undefined && publicOrigin === null) {
      // Sans cette trace, la page se charge mais chaque appel d'API répond 403 sans indice.
      const warning = "DESK_PUBLIC_ORIGIN ignored (expected a bare https origin): " + process.env.DESK_PUBLIC_ORIGIN;
      journal(warning);
      console.error(warning);
    }
    const { server } = await startDesk(
      orch,
      { port: resolvePort(process.env.DESK_PORT, CONFIG.port), tickMs: CONFIG.tickMs, publishedRefreshMs: CONFIG.publishedRefreshMs, publicOrigin },
      bus,
    );
    journal("server started http://127.0.0.1:" + server.port + (publicOrigin ? " (public " + publicOrigin + ")" : ""));
  } catch (e) {
    // Port occupé ou reprise impossible : on sort sans toucher aux runs (un exemplaire est peut-être déjà en route).
    console.error("Debunk Desk n'a pas démarré : " + errorMessage(e));
    process.exit(1);
  }
}

if (import.meta.main) await main();
