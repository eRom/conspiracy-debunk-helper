import type { DeskEvent, DeskSnapshot } from "../src/orchestrator.ts";
import { DEPOT_ID_PATTERN } from "../src/depot-id.ts";
import type { ProgressEvent } from "../src/stream.ts";
import { openLiveStream } from "./live.ts";
import {
  applySnapshot,
  renderAlerts,
  renderDraw,
  renderFollow,
  renderHeader,
  renderPanel,
  renderRunning,
  type PanelMode,
  type ViewState,
} from "./render.ts";

const state: ViewState = {
  snapshot: null,
  agentId: "",
  drawing: false,
  launching: false,
  drawError: null,
  notice: null,
  offline: false,
  live: {},
  now: Date.now(),
  panel: null,
};

const CLOCK_MS = 10_000;
const PROGRESS_REFRESH_MS = 300;
const RUN_ACTIONS = new Set(["stop", "relaunch", "deposit-anyway", "retry-deposit"]);

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const lastHtml = new Map<string, string>();

/** Remplace le contenu d'une zone seulement s'il a changé, en gardant le focus clavier sur le même bouton. */
function patch(id: string, html: string): void {
  if (lastHtml.get(id) === html) return;
  lastHtml.set(id, html);
  const el = byId(id);
  const active = document.activeElement as HTMLElement | null;
  const focusKey = active && el.contains(active) ? active.dataset.key : undefined;
  el.innerHTML = html;
  if (focusKey) el.querySelector<HTMLElement>('[data-key="' + CSS.escape(focusKey) + '"]')?.focus();
}

function renderPanelRegion(): void {
  const panelEl = byId("r-panel");
  panelEl.hidden = state.panel === null;
  const body = document.getElementById("panel-body");
  const wasAtBottom = !body || body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  const previousTop = body?.scrollTop ?? 0;
  const html = renderPanel(state);
  const changed = lastHtml.get("r-panel") !== html;
  patch("r-panel", html);
  if (!changed) return;
  const next = document.getElementById("panel-body");
  if (!next) return;
  // Le flux colle au bas tant qu'on y est ; ailleurs, la lecture en cours n'est pas déplacée.
  next.scrollTop = state.panel?.mode === "progress" && wasAtBottom ? next.scrollHeight : previousTop;
}

function render(): void {
  state.now = Date.now();
  patch("r-header", renderHeader(state));
  patch("r-alerts", renderAlerts(state));
  patch("r-draw", renderDraw(state));
  patch("r-running", renderRunning(state));
  patch("r-follow", renderFollow(state));
  renderPanelRegion();
}

let renderQueued = false;
/** Regroupe les rendus déclenchés en rafale (un flux d'agent peut émettre plusieurs événements à la fois). */
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 0);
}

/** Applique un instantané ; si le panneau de suivi s'est fermé faute de ligne, ses lectures en vol sont abandonnées. */
function applyFreshSnapshot(snapshot: DeskSnapshot): void {
  const hadPanel = state.panel !== null;
  applySnapshot(state, snapshot);
  if (hadPanel && state.panel === null) panelToken++;
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error ?? "erreur " + res.status;
  } catch {
    return "erreur " + res.status;
  }
}

/** POST JSON en même origine ; rend null en cas de succès, sinon le message d'erreur à afficher. */
async function post(path: string, body: unknown = {}): Promise<{ error: string | null; data: any }> {
  try {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) return { error: await readError(res), data: null };
    return { error: null, data: await res.json() };
  } catch {
    return { error: "serveur injoignable", data: null };
  }
}

// ---------------------------------------------------------------- panneau de suivi

let panelToken = 0;
let refreshTimer: number | undefined;

async function loadPanel(): Promise<void> {
  const panel = state.panel;
  if (!panel) return;
  const token = ++panelToken;
  const { slug, mode } = panel;
  try {
    const res = await fetch("/api/runs/" + encodeURIComponent(slug) + "/" + (mode === "progress" ? "progress" : "verification"));
    if (token !== panelToken || state.panel?.slug !== slug || state.panel.mode !== mode) return;
    if (res.status === 404) {
      state.panel.error = mode === "progress" ? "Aucun suivi disponible pour ce dossier." : "Pas de VERIFICATION.md pour ce dossier.";
    } else if (!res.ok) {
      state.panel.error = await readError(res);
    } else if (mode === "progress") {
      state.panel.events = (await res.json()) as ProgressEvent[];
      state.panel.error = null;
    } else {
      state.panel.verification = await res.text();
      state.panel.error = null;
    }
  } catch {
    if (token === panelToken && state.panel) state.panel.error = "serveur injoignable";
  }
  scheduleRender();
}

function openPanel(slug: string, title: string, mode: PanelMode): void {
  state.panel = { slug, title, mode, events: [], verification: null, error: null };
  render();
  void loadPanel();
}

/** Un événement de flux pour le dossier ouvert : relit la liste complète, ce qui évite tout doublon avec la première lecture. */
function refreshProgressSoon(): void {
  if (refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    if (state.panel?.mode === "progress") void loadPanel();
  }, PROGRESS_REFRESH_MS);
}

// ---------------------------------------------------------------- saisie du numéro de dépôt

// Le dialogue est statique dans index.html, hors des zones réécrites par render() : un instantané ne vide pas la saisie.
const depotDialog = byId("depot-dialog") as HTMLDialogElement;
const depotForm = byId("depot-form") as HTMLFormElement;
const depotInput = byId("depot-input") as HTMLInputElement;
const depotError = byId("depot-error");
const depotCancel = byId("depot-cancel") as HTMLButtonElement;
const depotSave = byId("depot-save") as HTMLButtonElement;
let depotSlug = "";
let depotBusy = false;
// Numéro de l'envoi en cours : une réponse tardive n'agit que si le dialogue est resté ouvert pour ce même envoi.
let depotSubmission = 0;

const depotValue = () => depotInput.value.trim();

function syncDepotDialog(): void {
  depotSave.disabled = depotBusy || !DEPOT_ID_PATTERN.test(depotValue());
  depotCancel.disabled = depotBusy;
}

function showDepotError(message: string | null): void {
  depotError.textContent = message ?? "";
  depotError.hidden = message === null;
}

function openDepotDialog(slug: string, title: string): void {
  depotSlug = slug;
  depotBusy = false;
  depotSubmission++;
  depotInput.value = "";
  byId("depot-article").textContent = title;
  showDepotError(null);
  syncDepotDialog();
  depotDialog.showModal();
  depotInput.focus();
}

async function submitDepotId(): Promise<void> {
  if (depotBusy || !DEPOT_ID_PATTERN.test(depotValue())) return;
  depotBusy = true;
  const submission = ++depotSubmission;
  const slug = depotSlug;
  showDepotError(null);
  syncDepotDialog();
  const { error } = await post("/api/runs/" + encodeURIComponent(slug) + "/depot-id", { depotId: depotValue() });
  // Si le dialogue a été rouvert entre-temps (autre ligne), l'état partagé n'est plus le nôtre : on n'y touche pas.
  const current = submission === depotSubmission;
  if (current) depotBusy = false;
  if (current && depotDialog.open) {
    if (error === null) {
      depotDialog.close(); // la ligne se met à jour par l'instantané en direct
      return;
    }
    showDepotError(error); // la valeur saisie reste en place
    syncDepotDialog();
    depotInput.focus();
    return;
  }
  // Dialogue fermé pendant l'envoi (double Échap) : un échec ne doit pas se perdre dans un dialogue fermé.
  if (error !== null) {
    state.notice = "Numéro de dépôt non enregistré : " + error;
    render();
  }
}

depotInput.addEventListener("input", () => {
  showDepotError(null);
  syncDepotDialog();
});
depotForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitDepotId();
});
depotCancel.addEventListener("click", () => depotDialog.close());
// Échap pendant l'envoi : le dialogue reste ouvert, le résultat doit rester lisible.
depotDialog.addEventListener("cancel", (event) => {
  if (depotBusy) event.preventDefault();
});
depotDialog.addEventListener("close", () => {
  // La ligne a pu être réécrite pendant la saisie : le focus revient sur le bouton de la même ligne s'il existe encore.
  byId("r-follow").querySelector<HTMLElement>('[data-action="depot-id"][data-slug="' + CSS.escape(depotSlug) + '"]')?.focus();
});

// ---------------------------------------------------------------- abandon d'un article

// Même principe que le dialogue du numéro : statique dans index.html, hors des zones réécrites par render().
const abandonDialog = byId("abandon-dialog") as HTMLDialogElement;
const abandonForm = byId("abandon-form") as HTMLFormElement;
const abandonError = byId("abandon-error");
const abandonCancel = byId("abandon-cancel") as HTMLButtonElement;
const abandonConfirm = byId("abandon-confirm") as HTMLButtonElement;
let abandonSlug = "";
let abandonBusy = false;
// Numéro de l'envoi en cours : une réponse tardive n'agit que si le dialogue est resté ouvert pour ce même envoi.
let abandonSubmission = 0;

function syncAbandonDialog(): void {
  abandonCancel.disabled = abandonBusy;
  abandonConfirm.disabled = abandonBusy;
}

function showAbandonError(message: string | null): void {
  abandonError.textContent = message ?? "";
  abandonError.hidden = message === null;
}

function openAbandonDialog(slug: string, title: string): void {
  abandonSlug = slug;
  abandonBusy = false;
  abandonSubmission++;
  byId("abandon-article").textContent = title;
  showAbandonError(null);
  syncAbandonDialog();
  abandonDialog.showModal();
  abandonCancel.focus(); // le geste est irréversible : le focus ne démarre jamais sur « Abandonner »
}

async function submitAbandon(): Promise<void> {
  if (abandonBusy) return;
  abandonBusy = true;
  const submission = ++abandonSubmission;
  const slug = abandonSlug;
  showAbandonError(null);
  syncAbandonDialog();
  const { error } = await post("/api/runs/" + encodeURIComponent(slug) + "/abandon");
  // Si le dialogue a été rouvert entre-temps (autre ligne), l'état partagé n'est plus le nôtre : on n'y touche pas.
  const current = submission === abandonSubmission;
  if (current) abandonBusy = false;
  if (current && abandonDialog.open) {
    if (error === null) {
      abandonDialog.close(); // la ligne disparaît par l'instantané en direct
      return;
    }
    showAbandonError(error);
    syncAbandonDialog();
    return;
  }
  if (error !== null) {
    state.notice = "Abandon impossible : " + error;
    render();
  }
}

abandonForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitAbandon();
});
abandonCancel.addEventListener("click", () => abandonDialog.close());
// Échap pendant l'envoi : le dialogue reste ouvert, le résultat doit rester lisible.
abandonDialog.addEventListener("cancel", (event) => {
  if (abandonBusy) event.preventDefault();
});

// ---------------------------------------------------------------- actions

async function runAction(action: string, button: HTMLElement): Promise<void> {
  const { slug = "", title = "", text = "", agent = "", mode = "" } = button.dataset;
  switch (action) {
    case "draw": {
      state.drawing = true;
      state.drawError = null;
      render();
      const { error } = await post("/api/draw");
      state.drawing = false;
      state.drawError = error;
      break;
    }
    case "launch": {
      state.launching = true;
      state.drawError = null;
      render();
      const { error } = await post("/api/launch", { textId: text, agentId: state.agentId });
      state.launching = false;
      state.drawError = error;
      break;
    }
    case "agent":
      state.agentId = agent;
      break;
    case "open-panel":
      openPanel(slug, title, "progress");
      return;
    case "open-verification":
      openPanel(slug, title, "verification");
      return;
    case "panel-mode":
      if (state.panel && state.panel.mode !== mode) {
        state.panel = { ...state.panel, mode: mode as PanelMode, error: null };
        render();
        void loadPanel();
        return;
      }
      break;
    case "depot-id":
      openDepotDialog(slug, title);
      return;
    case "abandon":
      openAbandonDialog(slug, title);
      return;
    case "close-panel":
      state.panel = null;
      panelToken++;
      break;
    case "dismiss-notice":
      state.notice = null;
      break;
    case "resume-queue": {
      state.notice = (await post("/api/queue/resume")).error;
      break;
    }
    default:
      if (RUN_ACTIONS.has(action)) {
        if (action === "relaunch") delete state.live[slug];
        state.notice = (await post("/api/runs/" + encodeURIComponent(slug) + "/" + action)).error;
      }
  }
  render();
}

document.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLElement>("button[data-action]");
  if (button) void runAction(button.dataset.action ?? "", button);
});

document.addEventListener("keydown", (event) => {
  // Échap appartient au dialogue tant qu'il est ouvert : le panneau de suivi reste en place.
  if (event.key === "Escape" && state.panel && !depotDialog.open && !abandonDialog.open) {
    state.panel = null;
    panelToken++;
    render();
  }
});

// ---------------------------------------------------------------- direct

function connect(): void {
  openLiveStream({
    createSource: () => new EventSource("/api/events"),
    onOpen: () => {
      state.offline = false;
      scheduleRender();
    },
    onError: () => {
      state.offline = true;
      scheduleRender();
    },
    onMessage: (data) => {
      const event = JSON.parse(data) as DeskEvent;
      if (event.type === "snapshot") {
        applyFreshSnapshot(event.snapshot);
      } else if (event.event.kind !== "session") {
        state.live[event.slug] = event.event;
        if (state.panel?.slug === event.slug) refreshProgressSoon();
      }
      scheduleRender();
    },
  });
}

async function start(): Promise<void> {
  render();
  try {
    const res = await fetch("/api/snapshot");
    if (res.ok) applyFreshSnapshot((await res.json()) as DeskSnapshot);
  } catch {
    state.offline = true;
  }
  render();
  connect();
  setInterval(render, CLOCK_MS);
}

void start();
