# Intention : Debunk Desk (poste de pilotage des vérifications)

Date : 2026-11-29. Design associé : `docs/superpowers/specs/2026-11-29-debunk-desk-design.md`.

## Intention
Romain contribue au programme « Participer » de conspiracydebunk.info avec des agents IA qui appliquent la skill `conspiracy-debunk`. Il veut supprimer la plomberie manuelle autour de chaque article pour pouvoir en traiter beaucoup (plus de 1 300 restants) sans charge mentale. Succès : choisir un article et un agent, lancer, et retrouver le numéro de dépôt et le suivi sans toucher au site ni à DEPOT.md.

## Ce que Romain a dit
- « La seule friction, c'est que je dois : 1. Aller sur leur site 2. Cliquer sur "ME PROPOSER UN TEXTE AU HASARD" 3. Attendre 4. Clicker sur "Copier le prompt pour une IA" 5. Créer un dossier avec le nom de l'article normalisé 6. Créer un fichier [...] MISSION.md avec le contenu du clipboard 7. Amender le DEPOT.md d'une nouvelle ligne : | Nom de l'article | `articles/<dossier-normalise>/` | DD-MM-YYYY | NA | todo | »
- « quand l'agent a terminé. Je dois retourner sur web [...] Je copie-colle le fichier VERIFICATION.md dans le formulaire, je mets mon pseudo "eRom" puis je click sur "Déposer ma vérification". Et là, j'obtiens le numéro de dossier que je reporte dans la colonne "dossier_id" du DEPOT.md »
- « C'est incroyablement long et pénible ! Alors que je voudrais aider (il y a plus de 1300 articles à fact-checker), cognitivement c'est pas simple »
- « On peut donc, "coder" de bout en bout le délire ? »
- « Je propose et tu dispose lol. Une petite interface. Choix des agents (pour le moment claude opus medium et agy neon high). Toujours lancer dans le dossier "~/dev/conspiracy-debunk" (pour profiter de la skill). »
- « 1. Je choisis de prendre un article (pas de sujet, juste un article. Équivalent de "Me proposer au hasard") 2. Je sélectionne un agent (c'est moi qui vois, suivant mon forfait, etc) 3. On prépare la recette de cuisine 4. L'agent se lance et il termine (en théorie la skill a un vérificateur python validant la réponse) 5. Si le VERIFICATION.md est OK -> Pousse la preuve -> Obtient le numéro de dépôt 6. On tient à jour ce qui a été fait (suivi) un DEPOT.md graphique quoi. »
- « "agy" a maintenant un niveau d'effort, donc "agy -p --model gemini-4-neon --effort high" »
- « oui on part là-dessus. »
- « je veux publier le dossier "articles" (pour dire qu'il existe) mais pas les sous-dossiers »

## Hypothèses (proposées par Claude, non contredites)
- Dépôt automatique dès que l'audit rejoué par l'app sort en 0 (lecture de « Si le VERIFICATION.md est OK -> Pousse la preuve »).
- Pseudo `eRom`, case « crédit » cochée.
- `/goal` remplacé par une consigne explicite désignant le dossier (mode sans fenêtre).
- Agents lancés sans demande de permission, hooks actifs.
- DEPOT.md garde son format ; l'état des runs vit ailleurs.
- Plusieurs articles peuvent tourner en parallèle.

## Objectifs, non-objectifs, anti-objectifs, contraintes
- Objectifs : tirage au hasard, choix d'agent, préparation du dossier, lancement, audit, dépôt, suivi graphique.
- Non-objectif : choisir un article par sujet (« pas de sujet, juste un article »).
- Contrainte : cwd `~/dev/conspiracy-debunk`.
- Contrainte : agents disponibles « pour le moment » Claude Opus medium et agy Neon high (liste appelée à évoluer).

## Comment c'est fait
- Romain a laissé le comment à Claude (« Je propose et tu dispose »).
- Claude a choisi : web app locale bun, profil Application d'erom-design, code dans `app/`, `git init` du projet.

## Questions et réponses
- Q (Claude) : niveau d'automatisation a, b ou c ? R : Romain a décrit son propre flux, avec dépôt sur audit OK.
- Q : web app locale, cet écran, ces choix par défaut ? R : « oui on part là-dessus », avec correction de la syntaxe agy (effort séparé du modèle).

## Approches considérées
- Web app locale bun : retenue.
- TUI terminal : écartée (pas de rendu soigné, pas de mobile), vue par Romain.
- Panneau Orca : écarté (dépendance à Orca, suivi graphique borné), vu par Romain.
- Pilotage de l'UI du site dans Phi : écarté (fragile, page ouverte des heures), vu par Romain.
- Dépôt 100 % HTTP : écarté (Turnstile), vu par Romain.

## Compréhension restituée
- Restitution du 29/11 (écran esquissé en texte, choix par défaut listés) : validée, correction de la commande agy.

## Relecture du builder (29/11, ajouté après coup)
Cinq questions, réglées ainsi :
1. Durée de vie du jeton de tirage : au moins un run (6 dépôts manuels réussis après vérification) ; refus traité en « dépôt en erreur ». Choix de Claude.
2. Réponse 202 : état « dépôt à clarifier », pas de réessai. Choix de Claude.
3. Audit à code 0 qui a sauté le contrôle des citations : proposition de Claude (bloquer, rejouer 3 fois, puis « Déposer quand même »). Romain : « oui » (29/11).
4. « Relancer » face à l'étape 1.3 de la skill : la consigne de relance donne la confirmation d'écrasement. Choix de Claude.
5. Runner Phi hors session d'agent : spike en tête du plan. Choix de Claude.

## Points ouverts
- Langue de l'UI : le profil Application prescrit l'anglais, la règle globale de Romain le français. Claude a tranché pour le français (à confirmer à la lecture).
