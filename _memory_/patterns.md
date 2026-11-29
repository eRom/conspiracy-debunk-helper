# Patterns (mise à jour : 2026-11-29)

- Identifiants et noms de tests en anglais, commentaires et copy UI en français ; les champs JSON du site restent en français (`texte_id`, `jeton`, `id_depot`, `erreur`…).
- Dépendances injectées dans l'orchestrateur (`OrchestratorDeps`) : tests avec faux agents, faux Phi, dossier temporaire ; jamais de réseau ni de vrai dépôt en test.
- Écritures disque atomiques (fichier temporaire + rename) ; DEPOT.md écrit via une file en mémoire, en relisant juste avant.
- États d'un run (`RunStatus`) avec historique ; `mutate` gardé par le statut attendu.
- Garde-fous de dépôt : `DESK_DRY_DEPOSIT=1` ; `DESK_FORCE_HANDOFF=1` (la main est demandée avant tout POST, même avec un jeton) ; marqueur `posting` avant le POST ; toute ambiguïté après envoi → `needs_check`, jamais de nouvel essai automatique.
- Journal append-only `app/data/logs/desk.log` (tirage, lancement, audit, dépôt, arrêt, relance).
- Commits : messages en français, préfixe conventionnel (`feat(app):`, `fix(app):`, `docs:`).
- Branches de travail depuis `main`, merge en fast-forward après revue finale et « oui » de Romain.
