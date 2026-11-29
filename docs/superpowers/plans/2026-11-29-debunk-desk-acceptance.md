# Recette de Debunk Desk sur le vrai chemin (29/11/2026)

Spec : [docs/superpowers/specs/2026-11-29-debunk-desk-design.md](../specs/2026-11-29-debunk-desk-design.md). Serveur réel (`bun src/server.ts`, 127.0.0.1:4848), interface pilotée dans Phi, vrais agents, vrais dépôts. Preuves brutes dans `app/data/logs/` (ignoré par git) et captures dans le scratchpad de la session.

| AC | Résultat | Preuve |
|---|---|---|
| AC-1 tirage | OK | Clic « Tirer un article » : texte affiché en 827 ms ; « Un autre » : autre texte. `desk.log` : `draw text=A13782866` puis `draw text=A5815005`. |
| AC-2 MISSION.md | OK | `prompt_ia({titre, date, url})` évalué dans la page du site via Phi, `cmp` avec `articles/christiane-taubira-…/MISSION.md` : identiques. |
| AC-3 ligne DEPOT.md | OK | Copie de DEPOT.md avant/après chaque clic « Lancer » : `diff` = une seule ligne `… \| NA \| todo \|` ajoutée, rien d'autre. |
| AC-4 deux agents | OK | Opus medium sur « Christiane Taubira… » et agy Neon high sur « Une chaîne russe… » : démarrés dans la racine du projet sans permission demandée, avancement affiché en direct, menés au bout (lignes passées à `done` par la skill). |
| AC-5 dépôt réel | OK | Audit rejoué vert (`audit … verdict=green exit=0`), dépôt sans geste : `deposit … status=deposited depot=fc5b8659 http=200` et `depot=c514b867 http=200` ; réponses `{"ok":true,"id_depot":…}` dans `deposit-<slug>-<ts>.log` ; `depot_id` écrit dans DEPOT.md. |
| AC-6 audit KO | OK | Dossier de test `zz-audit-ko` (tiret cadratin, NOTES.md absent), ligne en `done` : état « audit KO » avec 5 erreurs, aucun journal de dépôt ; « Relancer » : consigne avec confirmation d'écrasement et sortie d'audit (`ps`), puis « Arrêter » : `agent_failed` « arrêté », processus mort. Données de test mises à la corbeille. |
| AC-7 refus du site | OK (tests) | Suite `deposit.test.ts` et `orchestrator.test.ts` (409, 403, 429, 202, 5xx, rejeu) ; non provoquable en réel. |
| AC-8 redémarrage | OK | Serveur tué (pid noté) pendant les deux runs : agents vivants ; serveur relancé (deux fois) : runs retrouvés « en cours », puis audit et dépôt enchaînés par le serveur relancé. |
| AC-9 suivi | OK | Capture du suivi : 8 lignes de DEPOT.md, agent ou « inconnu », numéros, 6 « publié » (vérifié sur `/api/publies` : contributeur eRom) et 2 « déposé ». |
| AC-10 Turnstile | OK | Joué le 29/11 à 18:06 avec `DESK_FORCE_HANDOFF=1` (voir « Recette des suites ») : main demandée avant tout POST, « attend ta main » affiché, dépôt `ec879f3b` après la main rendue par Romain. |
| AC-11 rendu | OK | gate-vision (Gemini 4 Hydrogen high) : PASS 8/10 sur repos, en cours, audit KO ; C7 (copy française) = écart assumé de la spec, C8 (lien « Voir VERIFICATION.md ») corrigé ensuite. |

## Constats de la recette
- Les compteurs du site (en-tête) ne sont relus qu'au démarrage et au rafraîchissement des publications : après un dépôt, « déposés » reste en retard. Corrigé dans `fix/debunk-desk-suites`.
- La skill fait écrire aux agents leurs fichiers temporaires dans `scratch/` à la racine : ajouté au `.gitignore`.
- Après un redémarrage du serveur, un onglet ouvert pendant le démarrage peut rester « hors ligne » jusqu'au rechargement. Corrigé dans `fix/debunk-desk-suites`.

## Recette des suites (29/11/2026, branche `fix/debunk-desk-suites`)

Recettes jouées dans des worktrees du scratchpad (copie de DEPOT.md, `DESK_DRY_DEPOSIT=1`) sauf l'AC-10, joué depuis le dépôt avec un vrai dépôt et le go de Romain. Pour allonger le démarrage, le serveur est lancé avec `HTTPS_PROXY` pointé sur un serveur TCP Bun qui accepte les connexions sans jamais répondre : les lectures du site attendent leur délai de 10 s et l'API reste en 503 environ 20 s.

| Critère | Résultat | Preuve |
|---|---|---|
| Onglet après redémarrage | OK | 503 de 4 s à 21 s, onglet ouvert dans Phi « Connexion au serveur perdue » puis en ligne à 22 s (code final). Contre-épreuve sur `main` : toujours hors ligne 16 s après la fin de la reprise. |
| Compteurs après dépôt | OK | En-tête « 1 144 restants · 68 déposés » au lancement, « 1 143 · 69 » 9 s après le dépôt `ec879f3b` (relecture périodique prévue 6 min plus tard). |
| `DESK_FORCE_HANDOFF=1` (AC-10) | OK | Journal du round : `{"kind":"handoff"}` puis `{"kind":"posting"}` puis `{"kind":"response","status":200,"body":{"ok":true,"id_depot":"ec879f3b"}}` ; capture de l'interface « attend ta main » ; numéro écrit dans DEPOT.md. |
| Saisie du numéro | OK | Run injecté en « à vérifier » : « Enregistrer » grisé sur un numéro invalide, saisie intacte après 12 s de mises à jour, ligne passée « déposé » avec le numéro, DEPOT.md de la copie mis à jour. |
| Sortie à la publication | OK | Sur le vrai `/api/publies` : run « à vérifier » sur un article publié sous eRom passé « publié » ; run « dépôt à clarifier » sur un article publié par un autre contributeur passé « grillé » avec son nom. |
| Rendu | PASS 9/10 | gate-vision (Gemini 4 Hydrogen high), profil application, repos et dialogue ouvert ; seul écart C7 (copy française, voulue). |
