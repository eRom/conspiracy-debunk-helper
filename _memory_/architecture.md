# Architecture (mise à jour : 2026-11-29)

**Type** : poste de travail local pour contribuer au programme « Participer » de conspiracydebunk.info (contre-vérification des articles de Conspiracy Watch par des agents IA).

**Deux parties**
- **Skill `conspiracy-debunk`** (`.agents/skills/conspiracy-debunk/`, liée dans `.claude/skills/`) : un agent vérifie `articles/<slug>/` selon `PROTOCOLE.md` et `MISSION.md`, écrit `NOTES.md` et `VERIFICATION.md`, lance `scripts/audit_verification.py`, passe sa ligne DEPOT.md `todo` → `in-progress` → `done`.
- **Debunk Desk** (`app/`, Bun 1.4 + TypeScript, aucune dépendance npm) : serveur `Bun.serve` 127.0.0.1:4848 + une page (import HTML de Bun). Démarrage : `cd app && bun start`.

**Flux d'un article (Debunk Desk)**
1. Tirage : `GET /api/tirage?sauf=<ids>` (public, sans captcha) → texte + jeton `<id>.<ts>.<hmac>`.
2. Lancement : verrou `mkdir` du dossier, `MISSION.md` rendu depuis le modèle `prompt_ia` de `participer.js` (lu en direct), ligne DEPOT.md `todo`, run dans `app/data/runs/<slug>.json`, agent détaché (`claude -p` Opus medium ou `agy -p` Gemini 4 Neon high), flux stream-json dans `app/data/runs/<slug>.log`.
3. Fin d'agent : audit rejoué par l'app ; vert = exit 0 + ligne `done` + aucun avertissement de citation sautée ; empreinte sha256 de VERIFICATION.md gardée.
4. Dépôt : file unique ; runner Phi (agent Space) ouvre `/participer/`, attend le jeton Turnstile, `POST /api/depot` depuis la page ; `id_depot` écrit dans DEPOT.md.
5. Suivi : SSE vers la page ; « publié » si l'URL CW apparaît dans `/api/publies`.

**Dépendances externes critiques** : conspiracydebunk.info (`/api/etat`, `/api/tirage`, `/api/depot`, `/api/publies`, `participer.js`), Phi Browser (runner `~/.claude/skills/phi-browser/scripts/runner.mjs`), CLI `claude` et `agy` (`~/.local/bin`), `python3` pour l'audit.

**Docs** : `docs/superpowers/` (intention, spec, plan, recette du 29/11).
