Intention : [docs/superpowers/intents/2026-11-29-debunk-desk-intent.md](../intents/2026-11-29-debunk-desk-intent.md)

# Debunk Desk : poste de pilotage des vérifications Conspiracy Debunk

Statut : approved, 2026-11-29.

## Intention

Romain contribue au programme « Participer » de conspiracydebunk.info (1 323 textes restants au 29/11/2026) avec des agents IA qui appliquent la skill `conspiracy-debunk` du projet. Le travail de l'agent est déjà autonome ; ce qui coûte, c'est tout ce qu'il y a autour : tirer un texte sur le site, copier le prompt, créer le dossier, écrire MISSION.md, ajouter la ligne de DEPOT.md, lancer l'agent, puis revenir sur la page restée ouverte, coller VERIFICATION.md, déposer, reporter le numéro. Neuf gestes par article, et une page de navigateur à garder ouverte pendant toute la vérification.

But : réduire un article à deux choix (le texte, l'agent) et un clic, puis voir d'un coup d'œil où en est chaque article. Succès : un article lancé en moins de 30 secondes, plus aucun passage manuel sur le site ni dans DEPOT.md, numéro de dépôt retrouvé sans rien copier.

## Objectifs

1. Tirer un texte au hasard (équivalent du bouton « Me proposer un texte au hasard »), en pouvoir tirer un autre avant de lancer.
2. Choisir l'agent parmi des préréglages : Claude Opus 5.5 effort medium, agy Gemini 4 Neon effort high. Liste extensible par configuration.
3. Préparer le dossier : `articles/<slug>/MISSION.md` identique au prompt du site, ligne `todo` dans DEPOT.md.
4. Lancer l'agent sans fenêtre dans `/Users/recarnot/dev/conspiracy-debunk` et suivre son avancement en direct.
5. À la fin de l'agent, rejouer l'audit ; s'il passe, déposer VERIFICATION.md sur le site sans geste et écrire le numéro de dépôt dans DEPOT.md.
6. Suivi graphique de tous les articles de DEPOT.md : agent, date, numéro de dépôt, état (en cours, audit KO, déposé, grillé, publié), plus les compteurs du site.

## Non-objectifs (v1)

- Accès depuis l'iPhone ou le tailnet (possible ensuite avec la skill `serve-dashboard`).
- Lancement par lot, planifié (launchd) ou en file automatique.
- Relecture humaine obligatoire avant dépôt : Romain a retenu le dépôt automatique sur audit vert.
- Choisir un article par sujet.
- Modifier la skill `conspiracy-debunk` ou son script d'audit. Un écart bloquant constaté se remonte à Romain, il ne se corrige pas en douce.

## Anti-objectifs (échec même si « ça marche »)

- Contourner Turnstile ou tout contrôle du site. Le dépôt passe par un vrai navigateur (Phi) ; si Turnstile exige une interaction, la main revient à Romain.
- Un MISSION.md qui diverge du prompt du site (copie figée qui vieillit en silence).
- Un faux numéro dans DEPOT.md, ou un article affiché déposé alors que le site a refusé.
- Casser le format de DEPOT.md que la skill lit et édite.
- Perdre un agent en cours parce que le serveur a redémarré.

## Contraintes

- Cwd des agents : `/Users/recarnot/dev/conspiracy-debunk`. Claude découvre la skill par `.claude/skills/conspiracy-debunk` (lien vers `.agents/skills/conspiracy-debunk`), agy par `.agents/skills/`.
- Stack : TypeScript et bun. `node` uniquement pour le runner Phi (`/Users/recarnot/.claude/skills/phi-browser/scripts/runner.mjs`, script lu sur stdin), qui l'impose.
- Design : profil Application d'erom-design (dark natif macOS, tokens de `/Users/recarnot/dev/erom-design-system-application/design-system/tokens/`, consommés par `var()`). Écart assumé : copy de l'UI en français (règle globale de Romain, site et contenu entièrement francophones), alors que le profil prescrit l'anglais.
- Identifiants de code en anglais, commentaires et docs en français.
- Site : dépôt possible 120 s au plus tôt après le tirage (`delai_min_s`) ; un tirage ne réserve rien, le premier dépôt gagne ; limites 403/429 côté serveur.
- Isolation de la skill : un agent ne lit jamais MISSION, NOTES ou VERIFICATION d'un autre dossier. L'état de l'app (journaux d'agents, jetons) vit hors de `articles/`, pour qu'aucun agent ne tombe sur la sortie d'un autre run.
- Une seule tâche lourde à la fois sur le Mac (M1 Pro 16 Go) : les agents sont des appels distants, mais `yt-dlp`/`ffmpeg` peuvent tourner dans un run. Pas de plafond imposé en v1, le nombre de runs parallèles reste le choix de Romain.

## Ce que le site expose (relevé le 29/11/2026 dans Phi et par curl)

- `GET /api/etat` → `{"total":1381,"deposes":58,"restants":1323}`.
- `GET /api/tirage?sauf=<id1,id2,…>` → `{"texte":{"id","genre","titre","url","date","rubrique","mots"},"jeton","delai_min_s":120}` ou `{"fini":true}`. Public, sans cookie ni captcha. Jeton `<id>.<unix_ts du tirage>.<hmac>`. Durée de validité non publiée ; elle couvre au moins un run, puisque les 6 dépôts manuels du 29/11 ont été faits après la vérification. Un refus pour jeton périmé tombe dans « dépôt en erreur » avec le message du site (choix de Claude).
- Prompt : modèle dans `https://conspiracydebunk.info/participer.js?v=7`, ``function prompt_ia(t){return `…`;}``, variables `${t.titre}`, `${t.date||'non indiquée'}`, `${t.url}`. Le numéro `v=` vient de la page `/participer/`.
- `POST /api/depot`, JSON `{texte_id, jeton, verification, pseudo, credit, captcha}` ; `captcha` = valeur de `[name="cf-turnstile-response"]` sur la page. Réponses : 200 `{id_depot}` ; 202 `{message}` ; 409 `{erreur}` (refusé, typiquement déjà déposé par quelqu'un) ; 425 `{erreur}` (trop tôt) ; 403 et 429 `{erreur}` (captcha refusé, limite) ; autre `{erreur, details[]}` (validation).
- `GET /api/publies` → `[{url, titre, contributeur, date_publication}]`.
- Turnstile s'est rempli sans interaction dans un agent Space Phi (jeton de 837 caractères), le 29/11.

## Approches

- **Retenue : web app locale bun.** Un serveur `Bun.serve` et une page. Le serveur tire, prépare, lance les agents, lit leurs flux, rejoue l'audit et pilote Phi pour le dépôt. Vue graphique, ouvrable sur le tailnet plus tard. Validée par Romain le 29/11 (« oui on part là-dessus »).
- Battue : TUI terminal. Rapide, mais ni rendu soigné ni mobile.
- Battue : panneau de plugin Orca. Lie l'outil à Orca, et ses composants natifs bornent le suivi graphique.
- Battue (mécanisme) : piloter les boutons du site dans Phi (tirage, presse-papier, page ouverte des heures). Fragile, et un agent Space expire après 30 min sans activité.
- Battue : dépôt 100 % HTTP. Impossible sans contourner Turnstile.

## Conception

### Flux d'un article

1. **Tirer.** Le serveur appelle `/api/tirage` avec `sauf` = tous les ids connus localement (runs enregistrés et tirages de la session). La page montre titre, date, rubrique, nombre de mots, lien vers Conspiracy Watch. « Un autre » retire. Rien n'est écrit sur disque à ce stade : un tirage écarté ne laisse aucune trace.
2. **Lancer** avec l'agent choisi :
   - slug = titre normalisé : décomposition NFD, diacritiques retirés, minuscules, apostrophes `'` et `’` → `-`, tout autre caractère non alphanumérique → `-`, tirets fusionnés et rognés aux bords. La règle reproduit 5 des 6 dossiers existants ; le sixième (`la-pensee-a-lere-du-ragot-planetaire`) diverge et reste tel quel. Dossier déjà présent : lancement refusé avec un message.
   - MISSION.md = modèle extrait en direct de `participer.js`, variables substituées. Motif introuvable : lancement refusé, pas de copie de secours.
   - DEPOT.md : ligne ajoutée en fin de tableau, ``| <titre> | `articles/<slug>/` | <JJ-MM-AAAA du jour> | NA | todo |``.
   - État du run : `app/data/runs/<slug>.json` (texte_id, jeton, tiré le, url, titre, agent, pid, chemins des journaux, horodatages, état). `app/data/` est ignoré par git.
   - Agent lancé détaché du serveur, cwd = racine du projet, flux de sortie vers `app/data/runs/<slug>.log`, code de sortie capturé dans un fichier à part (le serveur peut être mort à ce moment-là).
3. **Consigne à l'agent**, identique pour tous : « Utilise la skill conspiracy-debunk pour vérifier le dossier articles/<slug>/. » Le dossier est désigné : la skill passe sa ligne à `in-progress` puis `done` d'elle-même, et deux runs parallèles ne se disputent plus la première ligne `todo`.
4. **Fin de l'agent.** Le serveur rejoue l'audit : `python3 .agents/skills/conspiracy-debunk/scripts/audit_verification.py articles/<slug>` depuis la racine.
   - Vert = code 0, ligne DEPOT.md à `done`, et aucun des avertissements qui signalent un contrôle des citations sauté : « verification verbatim ignoree » (page Conspiracy Watch injoignable ou adresse absente de MISSION.md) et « aucun extrait entre « ... » ». Le script sort en 0 dans ces cas (lignes 193, 198 et 261 du 29/11). (Proposé par Claude, validé par Romain le 29/11.)
   - Avertissement de citation : audit rejoué jusqu'à 3 fois à 10 min d'intervalle (panne réseau passagère), puis état « audit incomplet » avec un bouton « Déposer quand même ».
   - Code non nul : état « audit KO », sortie de l'audit visible, bouton « Relancer ».
   - Consigne de relance (choix de Claude) : « Utilise la skill conspiracy-debunk pour vérifier le dossier articles/<slug>/. NOTES.md et VERIFICATION.md existent déjà : je confirme que tu peux les reprendre et les corriger. Le dernier audit a échoué avec : <sortie de l'audit>. » Elle donne d'avance la confirmation que l'étape 1.3 de la skill exige avant d'écraser, sans modifier la skill. La ligne DEPOT.md reste dans l'état où l'agent l'a laissée ; la skill la repasse à `done` en fin de run. Reprise de session quand l'agent le permet, sinon run neuf avec la même consigne.
5. **Dépôt**, automatique sur vert, en file unique (un dépôt à la fois) : runner Phi, agent Space, ouverture de `/participer/`, attente d'un jeton Turnstile non vide (30 s), `fetch('/api/depot')` depuis la page avec le corps ci-dessus (`verification` = contenu de VERIFICATION.md, `pseudo` `eRom`, `credit` `true`), lecture du statut, puis `complete()` de l'agent Space.
   - 200 : `id_depot` écrit dans la colonne `depot_id`, état « déposé ».
   - 409 : état « grillé », DEPOT.md inchangé.
   - 202 : état « dépôt à clarifier » avec le `message` du site, aucun numéro écrit, aucun nouvel essai automatique : le client du site affiche ce cas en erreur, et un réessai risquerait un doublon (choix de Claude).
   - 425 : nouvel essai après le délai restant.
   - 403 ou 429 : état « dépôt refusé », file de dépôts suspendue jusqu'à ce que Romain la relance.
   - Turnstile vide après 30 s : `handOff` Phi vers Romain, état « attend ta main », reprise quand il rend la main.
   - Autre : état « dépôt en erreur » avec `erreur` et `details`.
6. **Publication.** Le serveur lit `/api/publies` au démarrage puis périodiquement, et marque « publié » les articles dont l'URL Conspiracy Watch y figure.

### Agents (préréglages)

- `claude-opus-medium` : `claude -p "<consigne>" --model claude-opus-5-5 --effort medium --output-format stream-json` et un mode de permission qui n'attend jamais de réponse (`--permission-mode bypassPermissions` pressenti). Drapeaux présents dans `claude --help` le 29/11 ; le builder confirme le jeu exact (`--verbose` éventuel pour le flux JSON) et que les hooks de Romain restent actifs.
- `agy-neon-high` : `agy --model gemini-4-neon --effort high --dangerously-skip-permissions --output-format stream-json -p "<consigne>"`. Le prompt se colle à `-p`, en dernier (sinon `-p` avale `--model` comme prompt : erreur constatée le 29/11). `agy --model gemini-4-neon --effort high -p "…"` répond, vérifié le 29/11.
- Les préréglages vivent dans un fichier de configuration : ajouter un agent = ajouter une entrée (id, libellé, binaire, arguments, format du flux).

### Persistance et reprise

- DEPOT.md reste la vérité sur l'avancement de la skill ; `app/data/runs/*.json` est la vérité sur les runs.
- Démarrage du serveur, réconciliation : pid vivant → en cours ; pid mort avec code de sortie → étape audit si pas faite ; audit vert sans dépôt → étape dépôt.
- Écriture de DEPOT.md : relire juste avant, ne toucher qu'à la ligne visée ou ajouter en fin, écriture atomique (fichier temporaire puis renommage). La skill édite le même fichier : fenêtre de course réduite, pas nulle, acceptée.
- Lignes de DEPOT.md sans run enregistré (les 6 du 29/11) : affichées dans le suivi, agent « inconnu ».
- Dépôt interrompu par un redémarrage (requête partie, réponse perdue) puis rejoué : un 409 à ce moment-là donne l'état « à vérifier », pas « grillé » (choix de Claude).

### Interface (une page)

```
Conspiracy Debunk                      1 323 restants · 58 déposés · toi : 6 déposés, 0 publié
──────────────────────────────────────────────────────────────────────────────────────────
[ Tirer un article ]   Le rap anti-conspi d'Akhenaton…   2015-03-25 · En bref · 178 mots ↗
                       [ Un autre ]   Agent  [ Opus medium | agy Neon high ]   [ Lancer ]
──────────────────────────────────────────────────────────────────────────────────────────
En cours
  ● Le rap anti-conspi d'Akhenaton…    agy Neon high   12 min   lit la page CW…        ›
Suivi
  ● La pensée à l'ère du ragot planétaire     inconnu   29-11-2026   d43c2a89   déposé
  ● Boston : les théories…                    Opus      29-11-2026   -          audit KO  Relancer
```

- En-tête : « Conspiracy Debunk » en texte brut ; compteurs du site (`restants`, `deposes`) ; compteurs de Romain (déposés, publiés).
- Bloc tirage : « Tirer un article » en action primaire tant que rien n'est tiré, puis « Lancer » devient la primaire ; texte tiré (titre, méta, lien Conspiracy Watch) ; « Un autre » ; choix d'agent en contrôle segmenté.
- « En cours » : une rangée par run (titre, agent, durée, dernière étape lisible tirée du flux). Clic : panneau de suivi en direct, flux de l'agent rendu en texte lisible (messages, appels d'outils résumés), jamais en JSON brut.
- « Suivi » : toutes les lignes de DEPOT.md, état en pastille aux couleurs à sens fixe du profil (vert en cours, jaune en attente, rouge erreur, violet agent, bleu action), numéro de dépôt en mono, actions contextuelles (Relancer, Relancer le dépôt, Voir VERIFICATION.md, Ouvrir sur Conspiracy Watch).
- Profil Application : pas de cards, rangées et filets inset, une seule action primaire bleue par panneau, aucune animation, SF Pro et SF Mono, tokens par `var()`, vrais `<button>` et `<input>` focusables au clavier.
- Mises à jour en direct, sans recharger la page.
- Rendu passé au juge `/erom-vision:gate-vision` (profil application) avant d'être montré à Romain.

### Configuration

Pseudo (`eRom`), crédit (`true`), port local, préréglages d'agents, chemin du runner Phi, délais (Turnstile 30 s, rafraîchissement des publications).

## Ordre imposé au plan

Le plan commence par un spike Phi depuis un process lancé par bun, hors de toute session d'agent : consentement Phi, agent Space ouvert, jeton Turnstile lu, `complete()`. Le spike n'envoie jamais `/api/depot` (ce serait un vrai dépôt). Il fixe aussi le mécanisme « attend ta main » (`handOffAndWait` dans un process vivant, ou watcher). Si Phi refuse un pilote hors session d'agent, retour à Romain avant toute autre tâche (relecture du builder, 29/11).

## Laissé au builder

Front en vanilla TypeScript ou petit framework ; transport du direct (SSE ou WebSocket) ; découpage des modules ; rendu exact du flux d'agent ; intervalle de rafraîchissement des publications ; port ; mécanisme de reprise de session à « Relancer » pour chaque agent.

## Critères d'acceptation

- **AC-1** — Comportement : quand Romain clique « Tirer un article », alors un texte jamais vérifié s'affiche (titre, date, lien) en moins de 3 s, et « Un autre » en propose un différent. Vérifié par : deux tirages successifs dans l'app, ids distincts dans le journal du serveur.
- **AC-2** — Comportement : quand il lance un article, alors `articles/<slug>/MISSION.md` est identique octet pour octet au texte que `prompt_ia()` du site produit pour ce texte. Vérifié par : `prompt_ia({titre, date, url})` évalué dans la page via Phi, `diff` vide avec le fichier.
- **AC-3** — Comportement : quand il lance un article, alors DEPOT.md gagne exactement la ligne ``| titre | `articles/<slug>/` | <date du jour> | NA | todo |`` et rien d'autre ne change. Vérifié par : `git diff DEPOT.md` juste après le lancement.
- **AC-4** — Comportement : quand il lance avec chacun des deux agents, alors l'agent démarre dans `/Users/recarnot/dev/conspiracy-debunk` sans attendre de permission, son avancement s'affiche pendant le run, et il va au bout. Vérifié par : un run réel par agent, journal du run, ligne passée à `done`.
- **AC-5** — Comportement : quand l'agent finit et que l'audit rejoué par l'app sort en 0, alors le dépôt part sans geste et le numéro renvoyé par le site apparaît dans l'app et dans `depot_id`. Vérifié par : premier dépôt réel, réponse 200 capturée dans le journal, `git diff DEPOT.md`.
- **AC-6** — Comportement : quand l'audit rejoué sort non nul, alors aucun dépôt ne part, l'article affiche « audit KO » avec la sortie de l'audit, et « Relancer » relance l'agent sur le même dossier. Vérifié par : dossier dont VERIFICATION.md est volontairement cassé (tiret cadratin), état affiché, aucune requête `/api/depot` dans le journal.
- **AC-7** — Comportement : quand le site répond 409, 403 ou 429, alors DEPOT.md ne reçoit aucun numéro, l'article affiche l'état correspondant, et sur 403 ou 429 la file de dépôts s'arrête. Vérifié par : tests du traitement des réponses (ces refus ne se provoquent pas en réel sans gêner le site).
- **AC-8** — Comportement : quand le serveur est arrêté puis relancé pendant qu'un agent tourne, alors l'agent continue, l'app le retrouve en cours, puis enchaîne audit et dépôt. Vérifié par : arrêt du serveur (pid noté) en plein run, relance, run mené à terme.
- **AC-9** — Comportement : quand Romain ouvre l'app, alors le suivi montre toutes les lignes de DEPOT.md (dont les 6 existantes) avec état, agent ou « inconnu », numéro de dépôt ; un article d'eRom qui apparaît dans `/api/publies` passe à « publié ». Vérifié par : capture de l'app comparée à DEPOT.md ; passage à « publié » constaté à la première publication d'un dépôt d'eRom.
- **AC-10** — Comportement : quand Turnstile ne fournit pas de jeton dans le délai, alors rien n'est posté, Phi demande la main à Romain et l'app affiche « attend ta main ». Vérifié par : délai Turnstile forcé à 0 s en configuration, état affiché, aucune requête `/api/depot`.
- **AC-11** — Comportement : l'écran principal respecte le profil Application au repos, avec un run en cours et avec un audit KO. Vérifié par : verdict PASS de `/erom-vision:gate-vision ds=application` sur les trois captures.
