# Debunk Desk Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** une web app locale qui tire un texte sur conspiracydebunk.info, prépare le dossier, lance un agent (Claude ou agy) avec la skill `conspiracy-debunk`, rejoue l'audit et dépose la vérification via Phi, avec un suivi graphique de DEPOT.md.

**Architecture:** un serveur `Bun.serve` (127.0.0.1:4848) héberge une page (import HTML de Bun, sans étape de build) et une API JSON plus un flux SSE. Un orchestrateur pur, injecté de ses dépendances, porte le cycle de vie d'un run ; les agents tournent détachés et écrivent leur flux JSON dans `app/data/runs/` ; le dépôt passe par le runner Phi (`node runner.mjs`, script sur stdin).

**Tech Stack:** bun 1.4.0 (vérifié le 29/11), TypeScript, aucune dépendance npm, `bun test`, CSS du DS Application d'erom-design.

**Spec:** `docs/superpowers/specs/2026-11-29-debunk-desk-design.md` (intention : `docs/superpowers/intents/2026-11-29-debunk-desk-intent.md`).

## Global Constraints

- Racine projet : `/Users/recarnot/dev/conspiracy-debunk` ; tout le code sous `app/` ; l'état sous `app/data/` (déjà dans `.gitignore`).
- Binaires en chemin absolu : `/Users/recarnot/.local/bin/claude`, `/Users/recarnot/.local/bin/agy`, `/opt/homebrew/bin/node`, `/opt/homebrew/bin/python3` ; runner Phi `/Users/recarnot/.claude/skills/phi-browser/scripts/runner.mjs`.
- Préréglage `claude-opus-medium`, arguments exacts : `["-p", <prompt>, "--model", "claude-opus-5-5", "--effort", "medium", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"]`. `--verbose` est obligatoire avec `stream-json` (erreur constatée le 29/11) ; les hooks PreToolUse tournent sous `bypassPermissions` (constaté le 29/11, fixture `claude-stream.jsonl`).
- Préréglage `agy-neon-high`, arguments exacts : `["--model", "gemini-4-neon", "--effort", "high", "--dangerously-skip-permissions", "--output-format", "stream-json", "-p", <prompt>]`. Le prompt est TOUJOURS le dernier argument, juste après `-p`.
- Reprise de session : claude `--resume <session_id>` ; agy `--conversation <conversation_id>` (insérés avant `-p` pour agy).
- Ligne DEPOT.md : ``| <titre> | `articles/<slug>/` | <JJ-MM-AAAA> | NA | todo |``. Ne jamais réécrire une autre ligne.
- Pseudo `eRom`, `credit: true`.
- Site : base `https://conspiracydebunk.info`. Aucun test, aucun spike n'envoie `POST /api/depot` : un vrai dépôt ne part que de l'app en marche, à la tâche 9.
- Audit : `/opt/homebrew/bin/python3 .agents/skills/conspiracy-debunk/scripts/audit_verification.py articles/<slug>`, cwd = racine. Contrôle des citations sauté = un avertissement contenant `verification verbatim ignoree` ou `aucun extrait entre « ... »`.
- Délais : Turnstile 30 s ; audit incomplet rejoué 3 fois à 10 min ; publications relues toutes les 10 min ; tick de l'orchestrateur 5 s ; attente de Romain côté Phi 1 800 s ; round de dépôt borné à `(turnstileTimeoutS + 1800 + 120) * 1000` ms.
- Environnement des processus lancés (agents et runner Phi) : copie de `process.env` sans `CLAUDECODE` ni aucune variable préfixée `CLAUDE_CODE_` ou `ORCA_` ; le runner Phi reçoit en plus `PHI_NO_SESSION_MIRROR=1` (sinon il se rattache à la session Claude Code ou Orca qui a lancé le serveur).
- Phi : toujours `complete({ success, message, immediate: true })` (sans `immediate`, `complete` se diffère de 300 s quand une session d'agent figure parmi les ancêtres, `helpers.mjs` l. 6296-6312) ; attente de Romain par `handOffAndWait(message, { timeout: 1800 })`, qui rend `{ timedOut: true }`, `{ owner: "agent" }` ou `{ gone: true }` (`helpers.mjs` l. 6245).
- Garde-fous de dépôt : `DESK_DRY_DEPOSIT=1` dans l'environnement du serveur → `depositRun` ne lance pas Phi et rend `{ status: "deposit_error", message: "dry run" }` ; `forceHandoff: true` dans la config → la main est demandée à Romain avant tout POST, même avec un jeton Turnstile présent (AC-10).
- Ne jamais modifier `.agents/skills/**`, `PROTOCOLE.md`, ni le format de `DEPOT.md`.
- Identifiants en anglais, commentaires en français, copy UI en français (écart assumé au DS, voir spec).
- Shell : jamais `rm` (`trash`) ; tuer seulement un pid noté au lancement (`process.kill(-pid)` sur le groupe d'un run détaché).
- Chaque run de test cité dans un rapport passe par `… > app/data/logs/<nom>.txt 2>&1; echo "exit $?"` et le fichier est nommé dans le rapport.

## Review Focus

- Titre qui donne un slug vide (que de la ponctuation) ou un dossier déjà présent, double clic sur « Lancer » compris : le lancement est refusé, rien n'est écrit. Tests : tâche 6, `launch refuses empty slug and existing folder` et `launch is exclusive under concurrency`.
- DEPOT.md modifié par un agent entre lecture et écriture de l'app : la ligne de l'agent survit. Test : tâche 1, `setDepotId keeps a concurrently edited row`.
- Agent qui sort en 0 sans avoir fini (quota épuisé, abandon, ligne restée `in-progress`) : « audit KO » avec la raison, aucun dépôt. Test : tâche 6, `exit 0 with in-progress row is audit_failed`.
- Dépôt en vol quand le serveur meurt, rejoué au redémarrage : un 409 donne « à vérifier », pas « grillé ». Test : tâche 6, `reconcile replays in-flight deposit as needs_check on 409`.
- Agent bloqué indéfiniment : un bouton « Arrêter » tue le groupe du pid noté et passe le run en « agent en échec ». Test : tâche 6, `stop kills the process group`. (Ajout de Claude, absent de la spec : sans lui un run figé ne se libère qu'à la main.)

---

### Task 0: Scaffold, config et pont Phi (spike bloquant)

**Files:**
- Create: `app/package.json`, `app/src/config.ts`, `app/src/phi.ts`, `app/scripts/phi-smoke.ts`

**Interfaces:**
- Produces: `CONFIG` (objet figé) avec `projectRoot`, `dataDir` (`<projectRoot>/app/data`), `runsDir`, `logsDir`, `bins: { claude, agy, node, python }`, `phiRunner`, `siteBase`, `pseudo: "eRom"`, `credit: true`, `port: 4848`, `turnstileTimeoutS: 30`, `auditRetries: 3`, `auditRetryDelayMs: 600_000`, `publishedRefreshMs: 600_000`, `tickMs: 5_000`.
- Produces: `CONFIG.forceHandoff` (`false` par défaut).
- Produces: `childEnv(extra?: Record<string, string>): Record<string, string>` dans `config.ts` : `process.env` filtré selon les Global Constraints, plus `extra`.
- Produces: `runPhiScript(script: string, opts?: { timeoutMs?: number; onLine?: (line: string) => void }): Promise<{ exitCode: number; stdout: string }>` : spawn de `CONFIG.bins.node CONFIG.phiRunner`, script écrit sur stdin, cwd = `projectRoot`, env = `childEnv({ PHI_NO_SESSION_MIRROR: "1" })`, stdout+stderr concaténés, `onLine` appelé pour chaque ligne au fil de l'eau, runner tué (pid noté) au-delà de `timeoutMs` (défaut 120 000).

- [ ] **Step 1:** `app/package.json` : `{"name":"debunk-desk","private":true,"type":"module","scripts":{"start":"bun src/server.ts","test":"bun test"}}`. Puis `codegraph init --yes` à la racine du projet.
- [ ] **Step 2:** `app/src/config.ts` avec les valeurs des Global Constraints.
- [ ] **Step 3:** `app/src/phi.ts` (`runPhiScript`).
- [ ] **Step 4:** `app/scripts/phi-smoke.ts` : round 1 = `enterContext({kind:'agent', name:'debunk-desk-smoke'})`, `openTab('https://conspiracydebunk.info/participer/')`, `waitForFunction` sur la longueur de `[name="cf-turnstile-response"]` (non nulle, timeout 30), `js("(async () => 42)()")`, `cliLog(JSON.stringify({tokenLen, asyncValue}))` ; round 2 = `enterContext` même nom puis `complete({success:true, message:'smoke', immediate:true})`. AUCUN `fetch` vers `/api/depot`. Option `--detached` : le script se relance lui-même détaché (`node:child_process`, `detached: true`, sortie vers `data/logs/phi-smoke-detached.txt`) et le parent sort aussitôt, pour que le round tourne sous un parent `launchd`, comme le serveur lancé par Romain depuis un terminal.
- [ ] **Step 5:** Run: `cd /Users/recarnot/dev/conspiracy-debunk/app && bun scripts/phi-smoke.ts > data/logs/phi-smoke.txt 2>&1; echo "exit $?"`. Expected: exit 0, `tokenLen` > 0, `asyncValue` 42, puis `{"done":true}` sans `deferred`. Puis `bun scripts/phi-smoke.ts --detached` et attente bornée (120 s) du même résultat dans `data/logs/phi-smoke-detached.txt`.
- [ ] **Step 6:** Si Phi affiche un consentement, s'arrête sur « lost its agent session » ou refuse un pilote hors session d'agent : STOP, rapport BLOCKED avec la sortie exacte. Ne rien contourner.
- [ ] **Step 7:** Commit `feat(app): pont Phi et configuration`.

### Task 1: Slug et DEPOT.md

**Files:**
- Create: `app/src/slug.ts`, `app/src/depot.ts`, `app/test/slug.test.ts`, `app/test/depot.test.ts`
- Test fixture: `app/test/fixtures/DEPOT.md` (copie du 29/11, déjà présente)

**Interfaces:**
- Produces: `slugify(title: string): string`
- Produces: `type DepotRow = { title: string; folder: string; date: string; depotId: string; status: string }` (`folder` sans backticks, ex. `articles/x/`)
- Produces: `parseDepot(md: string): DepotRow[]`, `appendDepotRow(md: string, row: DepotRow): string`, `setDepotId(md: string, folder: string, depotId: string): string` (lève `DepotRowNotFound`), `formatDate(d: Date): string` (`JJ-MM-AAAA`, heure locale), `readDepot(root: string): Promise<string>`, `updateDepot(root: string, mutate: (md: string) => string): Promise<void>` (relit, applique, écrit dans un fichier temporaire du même dossier puis `rename`).

- [ ] **Step 1: tests slug**, algorithme exécuté le 29/11 sur les 6 titres de DEPOT.md :
  - les titres « Plainte contre Tariq Ramadan : l'antisémitisme se déchaîne envers Henda Ayari », « Alex Jones et la guerre civile : l'échec d'une prophétie ? », « Boston : les théories conspirationnistes fleurissent », « Venezuela : l'opposant Henrique Capriles, cible de la théorie du complot », « « Conspire », thème de l'édition 2008 du festival Transmediale de Berlin » donnent exactement les noms de dossiers de DEPOT.md ;
  - « La pensée à l'ère du ragot planétaire » donne `la-pensee-a-l-ere-du-ragot-planetaire` (le dossier historique diverge, assumé) ;
  - « Le rap anti-conspi d'Akhenaton... qui va plaire aux conspirationnistes » donne `le-rap-anti-conspi-d-akhenaton-qui-va-plaire-aux-conspirationnistes` ;
  - « « … » » donne `""`.
- [ ] **Step 2:** lancer, constater l'échec.
- [ ] **Step 3:** `slugify`, algorithme vérifié, précédé d'un pré-mapping `œ`/`Œ` → `oe` et `æ`/`Æ` → `ae` (NFD ne les décompose pas : « cœur » donnerait `c-ur`) ; test `ligatures are expanded` : « Le cœur de l'œuvre » donne `le-coeur-de-l-oeuvre` :
```ts
title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/['’]/g, "-").replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")
```
- [ ] **Step 4: tests depot** (`parseDepot on fixture` : 6 lignes, la 2e a `depotId` `ac3620e1` et `status` `done`, les espaces après le dernier `|` sont tolérés ; `appendDepotRow appends after last row` : tout le texte d'origine est conservé octet pour octet, la nouvelle ligne est la dernière du tableau ; `appendDepotRow escapes pipes` : un titre contenant `|` ressort de `parseDepot` identique ; `setDepotId replaces only the depot cell` ; `setDepotId keeps a concurrently edited row` : partir de la fixture, passer une AUTRE ligne à `in-progress` dans le texte, puis `setDepotId` sur la cible, les deux changements coexistent ; `formatDate` : `new Date(2026, 10, 29)` donne `29-11-2026` ; `updateDepot is atomic` : dossier temporaire, aucun fichier temporaire restant après l'appel).
- [ ] **Step 5:** implémenter, faire passer, puis Run: `cd app && bun test test/slug.test.ts test/depot.test.ts > data/logs/t1.txt 2>&1; echo "exit $?"`. Expected: exit 0.
- [ ] **Step 6:** Commit `feat(app): slug et lecture-écriture de DEPOT.md`.

### Task 2: Client du site et MISSION.md

**Files:**
- Create: `app/src/site.ts`, `app/test/site.test.ts`
- Fixtures (déjà présentes, capturées le 29/11) : `participer.js` (v=7), `tirage.json` (jeton factice), `publies.json`, `MISSION-la-pensee.md`

**Interfaces:**
- Produces: `type DrawnText = { id: string; genre: string; titre: string; url: string; date: string | null; rubrique: string; mots: number; jeton: string; delaiMinS: number; drawnAt: number }`
- Produces: `drawText(exclude: string[], fetchImpl?: typeof fetch): Promise<DrawnText | { finished: true }>` (GET `/api/tirage?sauf=` + ids joints par `,` puis `encodeURIComponent`, comme le client du site)
- Produces: `fetchSiteState(fetchImpl?): Promise<{ total: number; deposes: number; restants: number }>`, `fetchPublished(fetchImpl?): Promise<Array<{ titre: string; url: string; date_publication: string; contributeur: string }>>`
- Produces: `extractPromptTemplate(js: string): string` (lève `PromptTemplateNotFound`), `renderMission(template: string, t: { titre: string; date: string | null; url: string }): string`, `fetchPromptTemplate(fetchImpl?): Promise<string>` (lit `/participer/`, y trouve `participer.js?v=<n>`, le télécharge, extrait).

- [ ] **Step 1: tests** : `empty date renders non indiquée` (sémantique `||` du site : `""` comme `null`) ; `title with dollar patterns renders literally` (un titre contenant `$&` et `$1` ressort tel quel) ; `unexpected placeholder throws` (un modèle contenant un autre `${…}` ou un antislash est refusé) ; `renderMission matches the site prompt` : template extrait de la fixture, rendu pour `{titre: "La pensée à l'ère du ragot planétaire", date: "2010-12-27", url: "https://www.conspiracywatch.info/la-pensee-a-lere-du-ragot-planetaire.html"}`, égal octet pour octet à `MISSION-la-pensee.md` (vérifié le 29/11) ; `null date renders non indiquée` ; `missing template throws` ; `drawText sends sauf and parses` (faux fetch : URL appelée = `https://conspiracydebunk.info/api/tirage?sauf=A1%2CB2`, résultat `id` `A7606527`, `delaiMinS` 120) ; `drawText maps fini` (`{"fini":true}` donne `{finished:true}`).
- [ ] **Step 2:** échec, puis implémentation. Extraction : début repéré par ``/function prompt_ia\(t\)\{return\s*`/`` (la fixture a une espace avant le backtick), fin au premier backtick suivi de `;}` après ce début ; refus (`PromptTemplateNotFound`) si le modèle contient un antislash ou un `${` autre que les trois motifs. Substitution littérale par `split/join` des trois motifs `${t.titre}`, `${t.date||'non indiquée'}` (valeur `t.date || "non indiquée"`), `${t.url}` ; aucune évaluation de code.
- [ ] **Step 3:** Run: `cd app && bun test test/site.test.ts > data/logs/t2.txt 2>&1; echo "exit $?"`. Expected: exit 0.
- [ ] **Step 4:** vérification réelle (lecture seule) : `cd app && bun -e 'import {fetchPromptTemplate} from "./src/site.ts"; const t = await fetchPromptTemplate(); console.log(t.startsWith("MISSION"), t.includes("${t.url}"))' > data/logs/t2-live.txt 2>&1; echo "exit $?"`. Expected: `true true`.
- [ ] **Step 5:** Commit `feat(app): client du site et rendu de MISSION.md`.

### Task 3: Agents et lecture de leur flux

**Files:**
- Create: `app/src/agents.ts`, `app/src/stream.ts`, `app/test/agents.test.ts`, `app/test/stream.test.ts`
- Modify: `app/src/config.ts` (ajout de `AGENT_PRESETS`)
- Fixtures : `claude-stream.jsonl`, `agy-stream.jsonl` (capturées le 29/11, épurées)

**Interfaces:**
- Produces: `type AgentPreset = { id: string; label: string; kind: "claude" | "agy"; model: string; effort: string }` ; `AGENT_PRESETS` = `claude-opus-medium` (label `Claude Opus 5.5 · medium`) et `agy-neon-high` (label `agy · Gemini 4 Neon high`).
- Produces: `buildPrompt(slug: string, auditOutput?: string): string`. Copy exacte : sans audit, `Utilise la skill conspiracy-debunk pour vérifier le dossier articles/<slug>/.` ; avec audit, la même phrase suivie de ` NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger. Le dernier audit a échoué avec : ` puis la sortie.
- Produces: `buildAgentCommand(preset: AgentPreset, prompt: string, resumeId?: string): string[]` (binaire inclus en tête).
- Produces: `launchDetached(cmd: string[], logPath: string, exitPath: string, cwd: string): number` (pid ; env = `childEnv()`), `isAlive(pid: number | undefined): boolean` (faux si `pid` absent ou ≤ 0), `readExitCode(exitPath: string): Promise<number | null>` (`null` si fichier absent ou vide : `echo $? >f` crée le fichier avant d'écrire), `stopRun(pid: number | undefined): void` (`process.kill(-pid, "SIGTERM")`, sans effet si `pid` absent ou ≤ 0 : `kill(-0)` tuerait le groupe du serveur).
- Produces: `type ProgressEvent = { kind: "session" | "text" | "tool" | "result" | "error"; text: string; sessionId?: string }` ; `parseStreamLine(kind: "claude" | "agy", line: string): ProgressEvent | null`.

- [ ] **Step 1: tests** : `claude command matches preset` (égalité stricte avec la liste des Global Constraints) ; `agy prompt is last after -p` ; `resume id is passed` (claude `--resume S1`, agy `--conversation C1` avant `-p`) ; `launchDetached captures output and exit code` : `["/bin/sh","-c","echo hello; exit 3"]`, attente bornée à 5 s du fichier de sortie, journal contenant `hello`, code 3 ; `stopRun kills the process group` : commande `["/bin/sh","-c","sleep 30"]`, `stopRun`, `isAlive` faux sous 2 s ; `claude stream fixture` : on lit, dans l'ordre, `session` (sessionId `92431554-969c-499e-b15d-5c00c8d0822a`), `tool` `Bash: echo probe-hi`, `text` `DONE`, `result` ; les événements hook, rate_limit et tool_result donnent `null` ; `agy stream fixture` : `session` (`4c16ae87-1ffc-43a7-8e78-a4b78b749a6b`), `tool` `run_command: echo probe-hi` (sur l'état `ACTIVE` uniquement), `text` `DONE`, `result` ; `garbage line returns null` ; `blank agy delta returns null` (le delta `"\n"` de la fixture) ; `error results map to error` (claude `is_error: true`, agy `status` ≠ `SUCCESS`, lignes synthétiques) ; `agent env drops session variables` (`CLAUDECODE=1` posé dans le parent, commande `["/bin/sh","-c","echo ${CLAUDECODE:-absent}"]`, journal contenant `absent`) ; `empty exit file reads null` ; `stopRun ignores missing pid`.
- [ ] **Step 2:** échec, puis implémentation. Lanceur détaché (vérifié le 29/11 sous bun) : `spawn("/bin/sh", ["-c", '"$@" >"$DESK_LOG" 2>&1; echo $? >"$DESK_EXIT"', "sh", ...cmd], { cwd, detached: true, stdio: "ignore", env: { ...process.env, DESK_LOG: logPath, DESK_EXIT: exitPath } })` de `node:child_process`, puis `unref()`. Résumé d'outil : nom puis le premier paramètre parlant (`command`, `file_path`, `url`, `pattern`, `query`, ou `CommandLine` chez agy), tronqué à 120 caractères.
- [ ] **Step 3:** Run: `cd app && bun test test/agents.test.ts test/stream.test.ts > data/logs/t3.txt 2>&1; echo "exit $?"`. Expected: exit 0.
- [ ] **Step 4:** Commit `feat(app): lancement détaché des agents et lecture de leur flux`.

### Task 4: Runs et audit

**Files:**
- Create: `app/src/runs.ts`, `app/src/audit.ts`, `app/test/runs.test.ts`, `app/test/audit.test.ts`

**Interfaces:**
- Produces: `type RunStatus = "running" | "agent_failed" | "auditing" | "audit_failed" | "audit_incomplete" | "deposit_queued" | "depositing" | "awaiting_human" | "deposited" | "conflict" | "needs_check" | "deposit_refused" | "deposit_unclear" | "deposit_error" | "published"`
- Produces: `type RunRecord = { slug: string; folder: string; textId: string; jeton: string; drawnAt: number; title: string; url: string; date: string | null; agentId: string; pid?: number; delaiMinS: number; sessionId?: string; logPath: string; exitPath: string; startedAt: number; endedAt?: number; status: RunStatus; auditAttempts: number; nextAuditAt?: number; lastAudit?: AuditResult; depositAttempts: number; depositInFlight?: boolean; depotId?: string; siteMessage?: string; history: Array<{ at: number; status: RunStatus; note?: string }> }`
- Produces: `loadRuns(dir: string): Promise<RunRecord[]>`, `saveRun(dir: string, run: RunRecord): Promise<void>` (atomique, `<slug>.json`), `setStatus(run: RunRecord, status: RunStatus, note?: string, at?: number): RunRecord` (ajoute à `history`).
- Produces: `type AuditResult = { exitCode: number; output: string; errors: string[]; warnings: string[]; quoteCheckSkipped: boolean }`, `parseAuditOutput(exitCode: number, output: string): AuditResult` (lignes `[AVERTISSEMENT] …` et `[ERREUR] …`, format lu dans `audit_verification.py` l. 293-306), `runAudit(root: string, slug: string): Promise<AuditResult>`, `auditVerdict(r: AuditResult, depotStatus: string | undefined): "green" | "incomplete" | "failed"` (code ≠ 0 ou ligne ≠ `done` : `failed` ; contrôle des citations sauté : `incomplete` ; sinon `green`).

- `quoteCheckSkipped` se calcule sur la sortie brute entière (le message de la l. 198 inclut l'exception, qui peut contenir un retour à la ligne), pas seulement sur les lignes `[AVERTISSEMENT]`.
- [ ] **Step 1: tests** : `saveRun then loadRuns round-trips` ; `setStatus appends history` ; `parse OK output`, `parse ECHEC output` (2 erreurs), `verbatim skipped is incomplete` (avertissement `Impossible de recuperer https://x (timeout) ; verification verbatim ignoree.`), `missing excerpt is incomplete` (`Item 3 : aucun extrait entre « ... » sur la premiere ligne.`), `length warning stays green` (avertissement de longueur seul), `in-progress row is failed even on exit 0`.
- [ ] **Step 2:** échec, implémentation, Run: `cd app && bun test test/runs.test.ts test/audit.test.ts > data/logs/t4.txt 2>&1; echo "exit $?"`. Expected: exit 0.
- [ ] **Step 3:** vérification réelle : `runAudit` sur `la-pensee-a-lere-du-ragot-planetaire` donne un verdict `green` avec la ligne `done` de DEPOT.md (dossier déjà audité le 29/11). Sortie dans `data/logs/t4-live.txt`.
- [ ] **Step 4:** Commit `feat(app): état des runs et audit rejoué`.

### Task 5: Dépôt via Phi

**Files:**
- Create: `app/src/deposit.ts`, `app/test/deposit.test.ts`

**Interfaces:**
- Consumes: `runPhiScript` (tâche 0), `RunRecord`, `RunStatus` (tâche 4).
- Produces: `type DepositPayload = { texte_id: string; jeton: string; verification: string; pseudo: string; credit: boolean }` (noms imposés par le client du site, fixture `participer.js`).
- Produces: `buildDepositScript(spaceName: string, payloadPath: string, turnstileTimeoutS: number, forceHandoff: boolean): string` : round Phi qui ouvre `/participer/` et attend le jeton Turnstile. Sur expiration (ou si `forceHandoff`) : `cliLog(JSON.stringify({ kind: "handoff" }))`, puis `handOffAndWait("Turnstile demande une vérification : valide-la puis clique « Hand back »", { timeout: 1800 })` ; `{ timedOut: true }` donne la sortie `{ kind: "handoff_timeout" }`, `{ gone: true }` la sortie `{ kind: "gone" }`, sans POST ; `{ owner: "agent" }` relit le jeton une fois. Lit le payload par `require("fs")`. Juste avant le POST : `cliLog(JSON.stringify({ kind: "posting" }))`. POST via `js()` (Phi attend les promesses : `awaitPromise: true`, `helpers.mjs` l. 2051) avec `captcha` = valeur du champ ; côté page, `await r.text()` puis `JSON.parse` protégé (corps non JSON → `{ raw: <texte tronqué à 500> }`) ; puis `cliLog(JSON.stringify({ kind: "response", status, body }))`.
- Produces: `buildCompleteScript(spaceName: string): string`.
- Produces: `parseRunnerOutput(stdout: string): { kind: "response"; status: number; body: any } | { kind: "handoff_timeout" } | { kind: "gone" } | { kind: "error"; message: string; afterPosting: boolean }` : la dernière ligne JSON dont `kind` est final (`response`, `handoff_timeout`, `gone`) ; à défaut `error`, avec `afterPosting` vrai si une ligne `posting` a été vue (`handoff` et `posting` sont des marqueurs, jamais un résultat).
- Produces: `type DepositOutcome = { status: RunStatus; depotId?: string; message?: string; retryAfterS?: number; stopQueue?: boolean }`, `mapDepositResponse(httpStatus: number, body: any, opts: { replayed: boolean; secondsSinceDraw: number; delaiMinS: number; attempts: number }): DepositOutcome`.
- Produces: `depositRun(run: RunRecord, verification: string, opts: { replayed: boolean; onHandoff?: () => void }): Promise<DepositOutcome>` : `DESK_DRY_DEPOSIT=1` → `{ status: "deposit_error", message: "dry run" }` sans Phi ; sinon écrit `app/data/runs/<slug>.payload.json`, round dépôt (`timeoutMs` des Global Constraints, `onHandoff` appelé sur la ligne `handoff`), round `complete`, puis : `response` → `mapDepositResponse` ; `handoff_timeout` → `awaiting_human` (message « main non rendue ») ; `gone` → `deposit_error` (« Space fermé dans Phi ») ; `error` avec `afterPosting` → `needs_check`, jamais de nouvel essai automatique ; `error` sans `afterPosting` → `deposit_error`.

- [ ] **Step 1: tests** : table `mapDepositResponse` : 200 `{id_depot:"d43c2a89"}` donne `deposited` et `depotId` ; 202 `{message:"m"}` donne `deposit_unclear` ; 409 donne `conflict`, ou `needs_check` si `replayed` ; 425 donne `deposit_queued` avec `retryAfterS` = `max(delaiMinS - secondsSinceDraw, 5)`, et `deposit_error` à partir de 5 tentatives (`attempts`) ; 403 et 429 donnent `deposit_refused` et `stopQueue` ; 400 `{erreur:"e", details:["a","b"]}` donne `deposit_error`, message `e : a ; b`. `parseRunnerOutput ignores noise`. `deposit script posts the payload once` : exécuter le script produit dans une `AsyncFunction` avec des helpers factices (`enterContext`, `openTab`, `waitForFunction` renvoyant 837, `js` qui capture l'expression, `cliLog`, `handOff`, `waitForAgentControl`, `require` servant un payload contenant guillemets, backticks, `${` et `</script>`) ; puis évaluer l'expression capturée avec un `fetch` et un `document` factices : une seule requête, `POST /api/depot`, corps JSON = payload + `captcha`, texte de vérification intact. `turnstile timeout hands off` : `waitForFunction` qui lève, `handOff` appelé, `waitForAgentControl` appelé, `handOffAndWait` appelé avec `{ timeout: 1800 }` après une ligne `handoff`, aucun POST sur `{ timedOut: true }` (sortie `handoff_timeout`) ni sur `{ gone: true }` (sortie `gone`) ; `force handoff asks before posting` (jeton présent, `forceHandoff` vrai : `handOffAndWait` précède le POST) ; `error after posting is needs_check` ; `non-JSON body is handled` (page qui répond du HTML en 502) ; `dry deposit never runs Phi`.
- [ ] **Step 2:** échec, implémentation, Run: `cd app && bun test test/deposit.test.ts > data/logs/t5.txt 2>&1; echo "exit $?"`. Expected: exit 0. Aucun appel réseau dans ces tests.
- [ ] **Step 3:** Commit `feat(app): dépôt via Phi et lecture des réponses du site`.

### Task 6: Orchestrateur

**Files:**
- Create: `app/src/orchestrator.ts`, `app/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: tout ce qui précède.
- Produces: `type DeskEvent = { type: "snapshot"; snapshot: DeskSnapshot } | { type: "progress"; slug: string; event: ProgressEvent }`.
- Produces: `type DeskRow = { title: string; folder: string; date: string; depotId: string; depotStatus: string; agentLabel: string; run?: RunRecord }` ; `type DeskSnapshot = { site: { total: number; deposes: number; restants: number } | null; mine: { deposited: number; published: number }; draw: DrawnText | { finished: true } | null; running: Array<{ run: RunRecord; lastEvent?: ProgressEvent }>; rows: DeskRow[]; queuePaused: boolean; agents: AgentPreset[] }` (agent « inconnu » pour une ligne sans run).
- Produces: `class Orchestrator`, constructeur `(deps: OrchestratorDeps)` où `OrchestratorDeps = { root: string; runsDir: string; now: () => number; fetchImpl: typeof fetch; launch: typeof launchDetached; isAlive: typeof isAlive; stop: typeof stopRun; audit: (slug: string) => Promise<AuditResult>; deposit: (run: RunRecord, verification: string, opts: { replayed: boolean; onHandoff?: () => void }) => Promise<DepositOutcome>; emit: (e: DeskEvent) => void }` ; méthodes `draw(): Promise<DrawnText | { finished: true }>`, `launch(textId: string, agentId: string): Promise<RunRecord>` (lève `LaunchError`), `relaunch(slug: string): Promise<RunRecord>`, `stop(slug: string): Promise<void>`, `depositAnyway(slug: string): Promise<void>`, `retryDeposit(slug: string): Promise<void>`, `resumeQueue(): void`, `reconcile(): Promise<void>`, `tick(): Promise<void>`, `refreshPublished(): Promise<void>`, `snapshot(): DeskSnapshot`, `progress(slug: string): ProgressEvent[]`, `verificationPath(slug: string): string | null` (runs et lignes historiques).

Comportements (spec, section « Flux d'un article ») : `draw` exclut les ids des runs et des tirages de la session ; `launch` ne fonctionne que sur un texte tiré dans la session, et écrit dans cet ordre MISSION.md, la ligne DEPOT.md puis le run, avant de lancer l'agent ; `tick` lit les journaux de façon incrémentale (offset dans le run), enchaîne fin d'agent, audit, file de dépôt (un seul dépôt à la fois, pause sur `stopQueue`) ; un 200 écrit `depotId` par `setDepotId` ; `reconcile` relance la file pour les runs `deposit_queued`, rejoue en `replayed: true` ceux qui avaient `depositInFlight` ou l'état `depositing`, rejoue l'audit d'un run trouvé en `auditing`, laisse `awaiting_human` tel quel (« Relancer le dépôt » reste possible), passe en `agent_failed` un run sans pid (« lancement interrompu ») ; pendant `tick`, un pid mort sans code de sortie donne `agent_failed` (« processus disparu sans code de sortie »). `launch` prend un verrou par `mkdir` non récursif du dossier de l'article (`EEXIST` → `LaunchError`) avant tout autre écriture. `onHandoff` passe le run en `awaiting_human`. Une ligne historique (sans run) est rapprochée de `/api/publies` par l'URL lue dans son MISSION.md (`/^Adresse\s*:\s*(https?:\/\/\S+)/m`, même règle que `audit_verification.py` l. 108-111).

- [ ] **Step 1: tests** (dossier temporaire avec copie de la fixture DEPOT.md, dépendances factices, horloge injectée) : `launch writes mission, depot row and run then starts the agent` (commande et cwd exacts, DEPOT.md = fixture + 1 ligne) ; `launch refuses empty slug and existing folder` (aucun fichier écrit, DEPOT.md inchangé) ; `launch is exclusive under concurrency` (`Promise.all` de deux `launch` du même texte : un succès, une seule ligne DEPOT.md, un seul lancement d'agent) ; `dead pid without exit file is agent_failed` ; `handoff marks awaiting_human` ; `reconcile re-audits an auditing run` ; `historical row is published by mission url` ; `green audit deposits once and writes depot id` ; `exit 0 with in-progress row is audit_failed` (aucun dépôt) ; `non-zero exit is agent_failed with log tail` (20 dernières lignes) ; `incomplete audit retries three times then waits for human` (re-audits à +10, +20, +30 min, puis `audit_incomplete`, `depositAnyway` déclenche le dépôt) ; `relaunch passes audit output and resume id` ; `refused deposit pauses the queue` (le run vert suivant attend `resumeQueue`) ; `reconcile replays in-flight deposit as needs_check on 409` ; `stop kills the process group` (`stop` factice appelé avec le pid, statut `agent_failed`, note `arrêté`) ; `published refresh marks eRom rows` (fixture `publies.json` modifiée pour contenir un dépôt d'`eRom`).
- [ ] **Step 2:** échec, implémentation, Run: `cd app && bun test > data/logs/t6.txt 2>&1; echo "exit $?"`. Expected: exit 0, toute la suite.
- [ ] **Step 3:** Commit `feat(app): orchestrateur du cycle de vie d'un article`.

### Task 7: Serveur et API

**Files:**
- Create: `app/src/server.ts`, `app/test/server.test.ts`

**Interfaces:**
- Consumes: `Orchestrator`.
- Produces: `createServer(orch: Orchestrator, opts: { port: number; hostname: "127.0.0.1" }): Server` et un point d'entrée qui monte l'orchestrateur réel, appelle `reconcile()`, programme `tick` et `refreshPublished`.
- Routes : `GET /` (import HTML `web/index.html`) ; `GET /api/snapshot` ; `GET /api/events` (SSE : un `snapshot` à la connexion, puis chaque `DeskEvent`) ; `POST /api/draw` ; `POST /api/launch` `{textId, agentId}` ; `POST /api/runs/:slug/relaunch` ; `POST /api/runs/:slug/stop` ; `POST /api/runs/:slug/deposit-anyway` ; `POST /api/runs/:slug/retry-deposit` ; `POST /api/queue/resume` ; `GET /api/runs/:slug/progress` ; `GET /api/runs/:slug/verification` (text/plain). Erreurs en JSON `{error}` : `LaunchError` et agent inconnu en 400, slug inconnu en 404. `Bun.serve` avec `idleTimeout: 0` (vérifié accepté par bun 1.4.0) et un commentaire SSE `: ping` toutes les 15 s, sinon le flux est coupé après 10 s sans trafic.

- [ ] **Step 1: tests** (port aléatoire, orchestrateur factice) : `launch with unknown agent is 400` ; `events stream starts with a snapshot` ; `unknown slug is 404` ; `server binds localhost only`.
- [ ] **Step 2:** échec, implémentation, Run: `cd app && bun test test/server.test.ts > data/logs/t7.txt 2>&1; echo "exit $?"`. Expected: exit 0.
- [ ] **Step 3:** Commit `feat(app): serveur local et API`.

### Task 8: Interface

**Files:**
- Create: `app/web/index.html`, `app/web/app.ts`, `app/web/styles.css`, `app/web/tokens/{colors,typography,geometry,base}.css` (copiés de `/Users/recarnot/dev/erom-design-system-application/design-system/tokens/` au commit `8d8ee42` ; pas `fonts.css` : police système `-apple-system` sur macOS)

**Interfaces:**
- Consumes: routes de la tâche 7, `DeskSnapshot`, `ProgressEvent`.

Avant d'écrire : lire en entier `/Users/recarnot/.claude/skills/erom-design/references/ds-application.md`. Pas de cards, rangées et filets inset, une seule action primaire bleue par panneau, aucune animation, tokens par `var()` uniquement, vrais `<button>` focusables, pas d'emoji ni de police d'icônes (glyphes `·` `↗` `›` `●`).

Copy exacte : `Conspiracy Debunk` ; compteurs `<n> restants · <n> déposés` et `toi : <n> déposés, <n> publiés`, au singulier pour 0 et 1 (« 0 publié », « 1 déposé ») ; boutons `Tirer un article`, `Un autre`, `Lancer`, `Arrêter`, `Relancer`, `Déposer quand même`, `Relancer le dépôt`, `Reprendre les dépôts` ; sections `En cours`, `Suivi` ; texte de fin de tirage `Tous les textes ont reçu une vérification.`

Libellés et couleurs d'état (spec : vert en cours, jaune en attente, rouge erreur, violet agent, bleu action) : `running` « en cours » et `auditing` « audit… » vert ; `deposit_queued` « dépôt en file », `depositing` « dépôt… », `awaiting_human` « attend ta main », `audit_incomplete` « audit incomplet », `needs_check` « à vérifier », `deposit_unclear` « dépôt à clarifier » jaune ; `agent_failed` « agent en échec », `audit_failed` « audit KO », `deposit_refused` « dépôt refusé », `deposit_error` « dépôt en erreur », `conflict` « grillé » rouge ; `deposited` « déposé » neutre (`--label-3`) ; `published` « publié » vert ; le libellé de l'agent (« Opus », « agy ») en violet. Orange n'est pas utilisé (le DS le réserve à « modifié »). Ligne sans run : `done` avec numéro donne « déposé », `todo` « à lancer », `in-progress` « en cours hors app ».

- [ ] **Step 1:** construire l'écran de la spec (section « Interface »), rangée « En cours » ouvrant un panneau de suivi qui affiche `progress` en texte lisible (jamais de JSON), mises à jour par `/api/events`.
- [ ] **Step 2:** Run: `cd app && DESK_DRY_DEPOSIT=1 bun src/server.ts` en arrière-plan (pid noté), `curl -s http://127.0.0.1:4848/api/snapshot` renvoie les 6 lignes de DEPOT.md. Captures (agent Space Phi, `screenshot()` sur `http://127.0.0.1:4848`) de l'écran au repos, avec un run en cours (run factice injecté dans `app/data/runs/` pointant vers un pid vivant de `sleep 600`), avec un audit KO. Arrêter le serveur et le `sleep` par leurs pids.
- [ ] **Step 3:** Commit `feat(app): interface du poste de pilotage`. Le juge `/erom-vision:gate-vision ds=application` est joué par le contrôleur sur les trois captures ; un FAIL renvoie à cette tâche.

### Task 9: Recette sur le vrai chemin (contrôleur, avec Romain)

Rien n'est codé ici : chaque critère d'acceptation de la spec est joué dans l'app en marche, et la preuve est consignée dans `docs/superpowers/plans/2026-11-29-debunk-desk-acceptance.md`.

- [ ] **AC-1:** deux tirages, ids distincts dans le journal.
- [ ] **AC-2:** lancement réel ; `prompt_ia({titre, date, url})` évalué dans la page via Phi ; `diff` vide avec MISSION.md.
- [ ] **AC-3:** `git diff` n'est pas utilisable (DEPOT.md suivi, mais l'agent le modifie aussitôt) : copie de DEPOT.md prise juste avant et juste après le clic, `diff` = une ligne ajoutée.
- [ ] **AC-4 et AC-5:** un run réel par agent, mené à terme, dépôt réel, réponse 200 dans le journal, `depot_id` écrit. Ce sont de vrais dépôts sous `eRom`, acceptés par Romain (dépôt automatique sur audit vert).
- [ ] **AC-6:** dossier de test `articles/zz-audit-ko/` avec un tiret cadratin dans VERIFICATION.md, sa ligne DEPOT.md en `done` (une ligne `todo` serait prise par une session parallèle) et un run factice : « audit KO », aucun `/api/depot` dans le journal ; « Relancer » joué, commande de relance constatée dans le journal (sortie d'audit dans la consigne), run aussitôt arrêté par « Arrêter » ; dossier ensuite mis à la corbeille (`trash`) et sa ligne retirée.
- [ ] **AC-7:** preuve = la suite de la tâche 6.
- [ ] **AC-8:** serveur arrêté (pid noté) pendant un run, relancé, run mené à terme.
- [ ] **AC-9:** capture du suivi comparée à DEPOT.md ; « publié » constaté à la première publication d'un dépôt d'`eRom` (peut rester ouvert).
- [ ] **AC-10:** `forceHandoff: true` en configuration, dépôt d'un run vert : Phi demande la main à Romain, l'app affiche « attend ta main », aucun POST tant qu'il n'a pas rendu la main.
- [ ] **AC-11:** verdict PASS de gate-vision sur les trois captures (tâche 8).
