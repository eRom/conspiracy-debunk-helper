# Conspiracy Debunk (Helper)

Contributions au programme « Participer » de [conspiracydebunk.info](https://conspiracydebunk.info/participer/) : des agents IA vérifient les textes de Conspiracy Watch selon le protocole du site, puis la vérification est déposée sur le site.

![macOS](https://img.shields.io/badge/platform-macOS-lightgrey) ![phi](https://img.shields.io/badge/browser-Phi_Browser-lightgrey) ![claude](https://img.shields.io/badge/agent-Claude_Code-orange) ![antigravity](https://img.shields.io/badge/agent-Antigravity-blue)

## Screens

| macOS          | iOS |
| ------------ | --- |
| ![](media/macos.png) | ![](media/ios.png) |

## Contenu

- `PROTOCOLE.md` : le protocole de vérification du site, en 10 points.
- `skills/conspiracy-debunk/` : la skill d'agent (déroulé de la vérification, modèle de notes, script d'audit).
- `DEPOT.template.md` : le modèle du registre `DEPOT.md` (dossier, date, numéro de dépôt, état `todo` / `in-progress` / `done`), qui reste local (voir [Fichiers locaux](#fichiers-locaux)).
- `articles/<slug>/` : un dossier par texte (`MISSION.md`, `NOTES.md`, `VERIFICATION.md`), non versionné.
- `app/` : Debunk Desk, le poste local qui enchaîne tirage, vérification, audit et dépôt.

### Fichiers locaux

Propres à chaque poste, ces fichiers sont listés dans `.gitignore` et n'apparaissent pas dans un clone :

- `DEPOT.md` : le registre des textes traités. Absent d'un clone neuf, il est créé depuis `DEPOT.template.md` au premier lancement de Debunk Desk ou de la skill. Un registre existant n'est jamais écrasé.
- `articles/<slug>/` : les dossiers de vérification.
- `app/config.yml` : les réglages du poste, à créer depuis `app/config.example.yml` (voir [Debunk Desk](#debunk-desk)).
- `app/data/` : l'état de Debunk Desk (runs, journaux, jetons de tirage).
- `.claude/skills/` et `.agents/skills/` : les liens vers la skill (voir [Installer la skill](#installer-la-skill)).

## Pré-requis

- [bun](https://bun.sh) pour Debunk Desk, `python3` pour le script d'audit.
- La CLI d'au moins un agent : `claude` (Claude Code) et/ou `agy` (Antigravity).
- Node 22 ou plus, exigé par la skill phi-browser.
- Phi Browser, pour le dépôt (voir ci-dessous).

### Phi Browser

**Pourquoi.** Le formulaire de dépôt de conspiracydebunk.info est protégé par Cloudflare Turnstile. Debunk Desk ne l'attaque pas en HTTP brut : il pilote Phi par le protocole DevTools (CDP), dans un Espace dédié qui réutilise la session du navigateur. Quand Turnstile exige une vérification humaine, Phi vous passe la main, puis reprend l'envoi une fois la main rendue.

**Installer Phi.** Télécharger l'application sur [phibrowser.com](https://phibrowser.com/fr/).

**Installer la skill phi-browser.** Dans Phi, Réglages > Développeur :

1. Activer « Autoriser les agents à contrôler Phi (CDP) ».
2. Sur « Installer le Skill phi-browser », ouvrir « Ajouter le skill à… » et choisir Claude Code. La skill arrive dans `~/.claude/skills/phi-browser/`, le chemin attendu par `phiRunner` dans `app/config.yml`.
3. Au premier dépôt, Phi demande d'autoriser le Desk. Pour un Desk lancé en service, sans personne devant l'écran, activer « Autoriser tous les agents ».

![Réglages > Développeur de Phi : installer la skill phi-browser](media/phi-install-agent-skill.png)

## Installer la skill

La skill vit dans `skills/conspiracy-debunk/`. Les agents la cherchent ailleurs : Claude Code dans `.claude/skills/`, Antigravity, Codex et Gemini CLI dans `.agents/skills/`. Ces deux dossiers ne sont pas versionnés : l'installation est à refaire après chaque clone.

### Avec bash

Depuis la racine du dépôt, deux liens symboliques. Ils suivent toute modification de la skill :

```bash
mkdir -p .claude/skills .agents/skills
ln -s ../../skills/conspiracy-debunk .claude/skills/conspiracy-debunk
ln -s ../../skills/conspiracy-debunk .agents/skills/conspiracy-debunk
```

### Avec skills.sh

La CLI [`skills`](https://skills.sh) installe depuis un chemin local :

```bash
npx skills add ./skills/conspiracy-debunk -a claude-code antigravity
```

Pour la skill seule, sans le reste du dépôt :

```bash
npx skills add eRom/conspiracy-debunk-helper --skill conspiracy-debunk -a claude-code antigravity
```

Installée seule, la skill attend à la racine du projet où travaille l'agent : `PROTOCOLE.md` et un dossier `articles/`. Elle crée `DEPOT.md` si besoin.

## Debunk Desk

Voir [Pré-requis](#pré-requis). Les réglages propres au poste (chemins des binaires, runner Phi, pseudo de dépôt, port) vivent dans `app/config.yml`, non versionné. À la première installation :

```bash
cd app
cp config.example.yml config.yml   # puis adapter les chemins et le pseudo
bun start
```

Sans `config.yml`, ou avec une clé manquante, mal typée ou inconnue, le Desk refuse de démarrer et nomme la clé fautive.

L'interface s'ouvre sur http://127.0.0.1:7914. Quand l'audit d'une vérification est vert, le dépôt part tout seul via Phi, sous le `pseudo` de `app/config.yml`.

Variables d'environnement :

- `DESK_DRY_DEPOSIT=1` : aucun dépôt n'est envoyé, pour manipuler l'interface sans conséquence.
- `DESK_FORCE_HANDOFF=1` : Phi demande la main avant chaque envoi, même quand le jeton Turnstile est déjà là.
- `DESK_PORT=7915` : port d'écoute à la place de 7914, pour lancer une copie de test à côté de l'exemplaire en service (une valeur invalide garde 7914). La copie partage `app/data` : à combiner avec `DESK_DRY_DEPOSIT=1`.
- `DESK_PUBLIC_ORIGIN=https://<machine>.<tailnet>.ts.net:8457` : origine admise en plus de localhost, pour piloter le Desk depuis un autre appareil via `tailscale serve`. Seule une origine https nue est retenue ; une autre valeur est ignorée et signalée dans le journal.

Tests : `cd app && bun test`.



