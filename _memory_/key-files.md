# Fichiers clés (mise à jour : 2026-11-29)

## Données et protocole
- `DEPOT.md` : tableau de suivi `| titre | dossier | date | depot_id | status |`, édité par la skill ET par l'app.
- `PROTOCOLE.md` : protocole en 10 points du site.
- `articles/<slug>/` : MISSION.md, NOTES.md, VERIFICATION.md (ignoré par git sauf `.gitkeep`).

## Skill
- `.agents/skills/conspiracy-debunk/SKILL.md` : workflow de l'agent.
- `.agents/skills/conspiracy-debunk/scripts/audit_verification.py` : audit (sortie `[AVERTISSEMENT]`/`[ERREUR]`, exit 0/1).

## Debunk Desk (`app/`)
- `src/config.ts` : CONFIG figé (chemins, binaires absolus, pseudo eRom, port 4848, délais), `childEnv()`, `AGENT_PRESETS`.
- `src/orchestrator.ts` : cycle de vie (tirage, lancement, tick, audit, file de dépôt, reconcile, publications, snapshot).
- `src/deposit.ts` : scripts Phi de dépôt, lecture des réponses du site, payload temporaire `data/payloads/`.
- `src/server.ts` : API + SSE, garde Host/Origin, validation des slugs, démarrage (port lié avant reprise).
- `src/agents.ts`, `src/stream.ts` : commandes des agents, lancement détaché, lecture des flux stream-json.
- `src/site.ts`, `src/depot.ts`, `src/slug.ts`, `src/runs.ts`, `src/audit.ts`, `src/phi.ts`, `src/journal.ts`.
- `web/` : `index.html`, `app.ts` (état, réseau), `render.ts`, `format.ts`, `styles.css`, `tokens/` (DS Application erom-design, commit 8d8ee42).
- `test/fixtures/` : échantillons réels du 29/11 (participer.js v=7, tirage, publies, flux claude/agy).
- `data/` (ignoré) : `runs/`, `logs/desk.log`, `logs/deposit-<slug>-<ts>.log`, `queue.json`.

## Suivi
- `.claude/notes/2026-11-29-debunk-desk-suites.md` : lot des 5 suites passé à une autre session.
