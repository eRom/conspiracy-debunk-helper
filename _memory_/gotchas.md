# Gotchas (mise à jour : 2026-11-29)

- **agy** : le prompt doit être le DERNIER argument, collé à `-p` ; sinon « -p took "--model" as its prompt » (exit 2). L'effort est `--effort`, séparé de `--model gemini-4-neon`. Vérifier : `agy --model gemini-4-neon --effort low -p "Reply OK"`.
- **claude -p** : `--output-format stream-json` exige `--verbose` (exit 1 sinon). Les hooks PreToolUse tournent sous `bypassPermissions`.
- **Phi** : `complete()` sans `immediate: true` se diffère de 300 s quand une session d'agent est parmi les ancêtres ; `PHI_NO_SESSION_MIRROR=1` pour le serveur ; le runner marche depuis un process orphelin (vérifié 29/11, ppid=1). `js()` coupe à 20 s.
- **participer.js** : `function prompt_ia(t){return ` suivi d'une ESPACE puis du backtick ; extraire par regex `return\s*` + backtick.
- **Slug** : l'apostrophe devient `-` ; le dossier historique `la-pensee-a-lere-du-ragot-planetaire` déroge (unique exception) ; œ→oe, æ→ae avant NFD.
- **Env** : un serveur lancé depuis Claude Code ou Orca hérite de `CLAUDECODE`, `CLAUDE_CODE_*`, `ORCA_*` : les retirer avant de lancer agents et runner (`childEnv()`).
- **Course relance/tick** (corrigée, 611527f) : verrou de lancement posé avant le premier await, pid enregistré seulement si le run est encore `running`.
- **Double instance** (corrigée, 212ee9b) : lier le port AVANT `reconcile`, sinon une 2e instance rejoue les dépôts.
- **Ouvert (passé à une autre session)** : onglet « hors ligne » après redémarrage (503 au démarrage ferme l'EventSource) ; compteurs du site figés après dépôt ; `needs_check` sans geste de sortie ; test `site.test.ts` qui fige une constante ; `forceHandoff` non réglable sans code (AC-10 non joué). Détail : `.claude/notes/2026-11-29-debunk-desk-suites.md`.
- La skill fait écrire les agents dans `scratch/` à la racine (ignoré par git depuis 9980e50).
