import type { DeskRow, DeskSnapshot } from "../src/orchestrator.ts";
import type { ProgressEvent } from "../src/stream.ts";
import {
  STATUS_VIEW,
  agentChoiceLabel,
  agentName,
  debunkPageUrl,
  detailText,
  drawMeta,
  formatDuration,
  lastStep,
  mineCounters,
  quotaCounter,
  readableEvents,
  rowActions,
  rowAgent,
  rowState,
  siteCounters,
  slugOfFolder,
  type RowAction,
  type Tone,
} from "./format.ts";

export type PanelMode = "progress" | "verification";

export type PanelState = {
  slug: string;
  title: string;
  mode: PanelMode;
  events: ProgressEvent[];
  // Texte de VERIFICATION.md une fois lu, ou null tant qu'il n'est pas chargé.
  verification: string | null;
  // Message d'échec du chargement (progress ou VERIFICATION.md), à afficher à la place du contenu.
  error: string | null;
};

export type ViewState = {
  snapshot: DeskSnapshot | null;
  agentId: string;
  drawing: boolean;
  launching: boolean;
  drawError: string | null;
  notice: string | null;
  // Le flux /api/events est coupé : l'écran n'est plus à jour.
  offline: boolean;
  live: Record<string, ProgressEvent>;
  now: number;
  panel: PanelState | null;
};

const ACTION_LABELS: Record<RowAction, string> = {
  stop: "Arrêter",
  relaunch: "Relancer",
  "deposit-anyway": "Déposer quand même",
  "retry-deposit": "Relancer le dépôt",
  "depot-id": "Saisir le numéro",
  abandon: "Abandonner",
  verification: "Voir VERIFICATION.md",
};

/** Applique un instantané du serveur : il fait foi, donc tout événement en direct plus ancien est abandonné. */
export function applySnapshot(state: ViewState, snapshot: DeskSnapshot): void {
  state.snapshot = snapshot;
  // Le panneau suit une ligne : si elle a disparu (article abandonné), il n'a plus rien à montrer.
  if (state.panel && !snapshot.rows.some((row) => slugOfFolder(row.folder) === state.panel?.slug)) state.panel = null;
  if (!snapshot.agents.some((agent) => agent.id === state.agentId)) state.agentId = snapshot.agents[0]?.id ?? "";
  // Après une reconnexion, un événement en direct périmé masquerait la dernière étape plus récente de l'instantané.
  state.live = {};
}

/** Échappe tout texte venu de l'extérieur (titres du site, sorties d'agent) avant de l'insérer dans le HTML. */
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const isWebUrl = (url: string) => /^https?:\/\//.test(url);

type ButtonOptions = {
  label: string;
  action: string;
  variant?: "primary" | "secondary" | "pill" | "link";
  small?: boolean;
  data?: Record<string, string>;
  disabled?: boolean;
  pressed?: boolean;
  title?: string;
};

function button(o: ButtonOptions): string {
  const data = o.data ?? {};
  const key = [o.action, ...Object.values(data)].join(":");
  const attrs = Object.entries(data)
    .map(([name, value]) => " data-" + name + '="' + esc(value) + '"')
    .join("");
  const classes = ["btn", "btn-" + (o.variant ?? "secondary"), o.small ? "btn-sm" : ""].filter(Boolean).join(" ");
  return (
    '<button type="button" class="' + classes + '" data-action="' + o.action + '" data-key="' + esc(key) + '"' + attrs +
    (o.pressed === undefined ? "" : ' aria-pressed="' + o.pressed + '"') +
    (o.title ? ' title="' + esc(o.title) + '"' : "") +
    (o.disabled ? " disabled" : "") + ">" + esc(o.label) + "</button>"
  );
}

const dot = (tone: Tone) => '<span class="dot dot-' + tone + '" aria-hidden="true"></span>';

export function renderHeader(state: ViewState): string {
  const snap = state.snapshot;
  const site = snap ? siteCounters(snap.site) : null;
  const mine = snap ? mineCounters(snap.mine) : "";
  const quota = snap ? quotaCounter(snap.quota) : "";
  return (
    '<h1 class="title">Conspiracy Debunk (Helper)</h1><div class="counters">' +
    (site ? "<span>" + esc(site) + "</span>" : "") +
    (mine ? "<span>" + esc(mine) + "</span>" : "") +
    (quota ? "<span>" + esc(quota) + "</span>" : "") +
    "</div>"
  );
}

/** File de dépôts en pause et message d'échec d'une action : les deux demandent un geste ou une lecture. */
export function renderAlerts(state: ViewState): string {
  let html = "";
  if (state.offline) {
    html += '<div class="alert" role="alert">' + dot("red") + '<span class="alert-text">Connexion au serveur perdue, nouvelle tentative…</span></div>';
  }
  if (state.snapshot?.queuePaused) {
    html +=
      '<div class="alert" role="status">' + dot("yellow") + '<span class="alert-text">File de dépôts en pause</span>' +
      button({ label: "Reprendre les dépôts", action: "resume-queue", small: true }) + "</div>";
  }
  if (state.notice) {
    html +=
      '<div class="alert" role="alert">' + dot("red") + '<span class="alert-text">' + esc(state.notice) + "</span>" +
      button({ label: "Fermer", action: "dismiss-notice", variant: "pill", small: true }) + "</div>";
  }
  return html;
}

export function renderDraw(state: ViewState): string {
  const snap = state.snapshot;
  if (!snap) return '<p class="hint">Chargement…</p>';
  const draw = snap.draw;
  const error = state.drawError ? '<p class="draw-error" role="alert">' + esc(state.drawError) + "</p>" : "";
  const quotaFull = snap.quota.used >= snap.quota.limit;

  if (draw && "finished" in draw) {
    return '<p class="draw-finished">Tous les textes ont reçu une vérification.</p>' + error;
  }
  if (!draw) {
    return (
      '<div class="draw-row">' +
      button({ label: "Tirer un article", action: "draw", variant: "primary", disabled: state.drawing || quotaFull }) +
      '<span class="hint">' +
      (quotaFull
        ? esc("Quota du jour atteint (" + snap.quota.used + "/" + snap.quota.limit + " dépôts) : reprise demain.")
        : "Un texte de Conspiracy Watch qui n'a pas encore reçu de vérification.") +
      "</span></div>" + error
    );
  }
  const link = isWebUrl(draw.url)
    ? ' <a class="ext" href="' + esc(draw.url) + '" target="_blank" rel="noopener noreferrer" aria-label="Ouvrir sur Conspiracy Watch" title="Ouvrir sur Conspiracy Watch">↗</a>'
    : "";
  const segments = snap.agents
    .map((agent) =>
      button({ label: agentChoiceLabel(agent), action: "agent", variant: "secondary", pressed: agent.id === state.agentId, data: { agent: agent.id } }),
    )
    .join("");
  return (
    '<div class="draw-row">' +
    button({ label: "Un autre", action: "draw", disabled: state.drawing || quotaFull }) +
    '<div class="draw-text"><div class="draw-title">' + esc(draw.titre) + link + '</div><div class="draw-meta">' + esc(drawMeta(draw)) + "</div></div>" +
    '<div class="draw-agent"><span class="caption">Agent</span><div class="seg" role="group" aria-label="Agent">' + segments + "</div></div>" +
    button({ label: "Lancer", action: "launch", variant: "primary", disabled: state.launching || quotaFull, data: { text: draw.id } }) +
    "</div>" + error
  );
}

function stepHtml(entry: DeskSnapshot["running"][number], state: ViewState): string {
  const { run } = entry;
  if (run.status !== "running") {
    const note = run.history.at(-1)?.note ?? "";
    return '<span class="step">' + esc(note.split("\n")[0] ?? "") + "</span>";
  }
  const step = lastStep(entry, state.live[run.slug]);
  if (!step) return '<span class="step">démarrage…</span>';
  return '<span class="step step-' + step.kind + '">' + esc(step.text) + "</span>";
}

export function renderRunning(state: ViewState): string {
  const snap = state.snapshot;
  const head = '<h2 class="section">En cours</h2>';
  if (!snap) return head;
  if (snap.running.length === 0) return head + '<p class="hint row-hint">Aucun article en cours.</p>';
  const rows = snap.running
    .map((entry) => {
      const { run } = entry;
      const view = STATUS_VIEW[run.status];
      const selected = state.panel?.slug === run.slug ? " is-selected" : "";
      const duration = formatDuration((run.endedAt ?? state.now) - run.startedAt);
      return (
        '<div class="row row-running' + selected + '">' +
        '<button type="button" class="row-main" data-action="open-panel" data-slug="' + esc(run.slug) + '" data-title="' + esc(run.title) +
        '" data-key="open:' + esc(run.slug) + '">' +
        dot(view.tone) + '<span class="cell-title">' + esc(run.title) + "</span>" +
        '<span class="cell-agent">' + esc(agentName(snap.agents, run.agentId)) + "</span>" +
        '<span class="cell-duration">' + esc(duration) + "</span>" + stepHtml(entry, state) +
        '<span class="cell-state tone-' + view.tone + '">' + esc(view.label) + '</span><span class="chev" aria-hidden="true">›</span></button>' +
        (run.status === "running" ? button({ label: "Arrêter", action: "stop", small: true, data: { slug: run.slug } }) : "") +
        "</div>"
      );
    })
    .join("");
  return head + rows;
}

function followRow(row: DeskRow, agents: DeskSnapshot["agents"]): string {
  const state = rowState(row);
  const slug = slugOfFolder(row.folder);
  const detail = detailText(row.run);
  const actions = rowActions(row);
  const actionButton = (action: RowAction, variant: "pill" | "link") =>
    button({
      label: ACTION_LABELS[action],
      action: action === "verification" ? "open-verification" : action,
      small: true,
      variant,
      data: { slug: slug ?? "", title: row.title },
    });
  // VERIFICATION.md a sa propre colonne (alignée d'une ligne à l'autre) ; les gestes qui engagent quelque chose passent sous le titre.
  const verification = actions.includes("verification") ? actionButton("verification", "link") : "";
  const buttons = actions.filter((action) => action !== "verification" && action !== "stop").map((action) => actionButton(action, "pill")).join("");
  const url = row.run?.url ?? row.url;
  // Deux liens à colonnes fixes : le texte d'origine (Conspiracy Watch) et sa vérification publiée (Conspiracy Debunk).
  // La page Conspiracy Debunk n'existe qu'une fois l'article publié (404 avant) : en attendant, « debunk » reste estompé.
  const published = row.published || row.run?.status === "published";
  const debunkUrl = url ? debunkPageUrl(url) : null;
  const watch =
    url && isWebUrl(url)
      ? '<a class="link-watch" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" aria-label="Ouvrir sur Conspiracy Watch" title="Ouvrir sur Conspiracy Watch">watch ↗</a>'
      : "";
  const debunk = !debunkUrl
    ? ""
    : published
      ? '<a class="link-debunk" href="' + esc(debunkUrl) + '" target="_blank" rel="noopener noreferrer" aria-label="Voir la vérification publiée sur Conspiracy Debunk" title="Voir la vérification publiée sur Conspiracy Debunk">debunk ↗</a>'
      : '<span class="link-off" title="Pas encore publié sur Conspiracy Debunk">debunk</span>';
  const id = row.depotId.trim() === "" || row.depotId.trim().toUpperCase() === "NA" ? "-" : row.depotId.trim();
  return (
    '<div class="row row-follow"><div class="row-line">' + dot(state.tone) +
    '<span class="cell-title">' + esc(row.title) + "</span>" +
    '<span class="cell-link">' + watch + "</span>" +
    '<span class="cell-link">' + debunk + "</span>" +
    '<span class="cell-agent' + (row.run || row.agentLabel !== "inconnu" ? "" : " is-unknown") + '">' + esc(rowAgent(row, agents)) + "</span>" +
    '<span class="cell-date">' + esc(row.date) + "</span>" +
    '<span class="cell-id">' + esc(id) + "</span>" +
    '<span class="cell-state tone-' + state.tone + '">' + esc(state.label) + "</span>" +
    '<span class="cell-verify">' + verification + "</span></div>" +
    (detail || buttons
      ? '<div class="row-extra">' + (detail ? '<pre class="detail">' + esc(detail) + "</pre>" : "") +
        (buttons ? '<div class="row-actions">' + buttons + "</div>" : "") + "</div>"
      : "") +
    "</div>"
  );
}

export function renderFollow(state: ViewState): string {
  const head = '<h2 class="section">Suivi</h2>';
  const snap = state.snapshot;
  if (!snap) return head;
  if (snap.rows.length === 0) return head + '<p class="hint row-hint">DEPOT.md ne contient aucune ligne.</p>';
  // Les plus récentes d'abord : DEPOT.md s'écrit à la suite.
  return head + [...snap.rows].reverse().map((row) => followRow(row, snap.agents)).join("");
}

function feedItem(event: ProgressEvent): string {
  const text = esc(event.text);
  switch (event.kind) {
    case "tool":
      return '<li class="feed-item feed-tool"><span class="feed-glyph" aria-hidden="true">›</span><code>' + text + "</code></li>";
    case "result":
      return '<li class="feed-item feed-result"><span class="feed-glyph" aria-hidden="true">●</span><p>' + (text || "Terminé") + "</p></li>";
    case "error":
      return '<li class="feed-item feed-error"><span class="feed-glyph" aria-hidden="true">●</span><p>' + text + "</p></li>";
    default:
      return '<li class="feed-item feed-text"><p>' + text + "</p></li>";
  }
}

export function renderPanel(state: ViewState): string {
  const panel = state.panel;
  if (!panel) return "";
  const row = state.snapshot?.rows.find((r) => slugOfFolder(r.folder) === panel.slug);
  const status = row ? rowState(row) : null;
  let body: string;
  if (panel.error) {
    body = '<p class="panel-empty">' + esc(panel.error) + "</p>";
  } else if (panel.mode === "verification") {
    body = panel.verification === null ? '<p class="panel-empty">Chargement…</p>' : '<pre class="doc">' + esc(panel.verification) + "</pre>";
  } else {
    const events = readableEvents(panel.events);
    body = events.length === 0 ? '<p class="panel-empty">Aucune étape pour l\'instant.</p>' : '<ol class="feed">' + events.map(feedItem).join("") + "</ol>";
  }
  return (
    '<header class="panel-head"><div class="panel-titles"><div class="panel-title">' + esc(panel.title) + "</div>" +
    (status ? '<div class="panel-sub tone-' + status.tone + '">' + esc(status.label) + "</div>" : "") + "</div>" +
    button({ label: "Fermer", action: "close-panel", variant: "pill", small: true }) + "</header>" +
    '<div class="panel-tabs"><div class="seg" role="group" aria-label="Contenu du panneau">' +
    button({ label: "Avancement", action: "panel-mode", pressed: panel.mode === "progress", data: { mode: "progress" } }) +
    button({ label: "VERIFICATION.md", action: "panel-mode", pressed: panel.mode === "verification", data: { mode: "verification" } }) +
    '</div></div><div class="panel-body" id="panel-body">' + body + "</div>"
  );
}
