# Admin shell : un agent dans le moteur en production

Un MCP qui donne à un agent (Claude Code) une console JavaScript **dans le processus du moteur en cours d'exécution** : mêmes singletons, même mémoire, même base. Pour ce que le flux et les pages d'admin ne prévoient pas : débloquer un pipeline, reprendre un téléchargement raté, vider un cache, diagnostiquer.

**DÉCIDÉ (2026-12-16)** : un shell générique plutôt qu'un catalogue d'actions. L'agent lit le code du dépôt et appelle les services existants ; aucun outil métier à écrire ni à maintenir en double de l'admin.

## Principe

- Le moteur ne fait qu'**exposer une poignée** au démarrage (`services/admin-shell.ts` → `exposeShell` de `libs/admin-shell`) : `globalThis.__adminShell`. Aucun port, aucune route, aucun `eval` dans le moteur.
- Le relais (`libs/admin-shell/src/relay.ts`) est un serveur MCP sur stdio, lancé **dans le conteneur** par `docker exec`. À chaque appel : il envoie `SIGUSR1` au processus Node (qui ouvre son inspecteur sur `127.0.0.1:9229`, dans le réseau du conteneur seulement), exécute le script par `Runtime.evaluate`, puis **referme l'inspecteur** et attend qu'il soit fermé.
- Accès = SSH sur le serveur + docker. Rien de plus n'est exposé : qui peut s'en servir pouvait déjà tout faire.
- Journal : chaque script part dans les logs du moteur (contexte `AdminShell`, niveau warn, script complet), et Node y écrit `Debugger listening on…` / `Debugger ending on…` à chaque ouverture.

## Brancher dans Claude Code

Production (alias SSH `pi`) :

```bash
claude mcp add crn-flix -- ssh pi docker exec -i crn-flix-api node node_modules/@crn-flix/admin-shell/dist/relay.js --name crn-flix
```

Bac à sable local (`pnpm dev`, macOS : processus trouvé par `ps`) :

```bash
pnpm --filter @crn-flix/admin-shell build
claude mcp add crn-flix-sandbox -- node libs/admin-shell/dist/relay.js --name crn-flix-sandbox --match components/api/dist/main
```

Permissions conseillées (`.claude/settings.local.json`) : autoriser `mcp__crn-flix__query` (lecture seule garantie par Postgres), **ne jamais** autoriser `mcp__crn-flix__run` d'office : chaque script s'affiche et se valide.

Options du relais : `--pid` (sinon le processus `node` dont les arguments contiennent `--match`, défaut `dist/main`), `--port` (défaut 9229), `--name`.

## Outils

| Outil | Ce qu'il fait |
|---|---|
| `run` | le code est le corps d'une fonction async : `return` le résultat (sérialisé en JSON : classes, `Map`, `Set`, dates, erreurs lisibles), `await` libre, `print(...)` ajoute des notes. Portée : `get(nom)` un singleton par jeton ou nom de classe (`get('LibraryShelves')`, `get('Player')` ou `get('JellyfinPlayer')`), `list()` tous les noms, `require` enraciné dans l'app, `query(sql, params)` |
| `query` | SQL par le pool du moteur, transaction `READ ONLY` annulée, `statement_timeout` 30 s |

**Promesses laissées en arrière-plan** : toute promesse née pendant un script (et dans ses continuations asynchrones) qui échoue sans que personne ne l'écoute est journalisée (`Admin shell script left a rejected promise`) au lieu d'atteindre le gestionnaire `unhandledRejection` du moteur, qui l'arrêterait. Mécanisme : `AsyncLocalStorage` + `v8.promiseHooks`, actif seulement pendant l'exécution d'un script (`libs/admin-shell/src/guard.ts`) ; une rejection née hors d'un script garde son comportement normal.

Délai par appel : 60 s par défaut (`timeoutSeconds`, max 600). Au-delà, si la boucle d'événements tourne encore, le script ne fait qu'attendre : il **continue en arrière-plan** (vérifier plus tard). Si elle est bloquée (boucle synchrone), le script est interrompu (`Runtime.terminateExecution`) sans tuer le moteur.

## Règles pour l'agent (DÉCIDÉ)

1. **Lire avant d'agir** : un script de lecture qui montre ce qui sera touché, puis le script qui agit — une action par script.
2. **Passer par les services** (`get('X').methode()`) : ils tiennent les invariants (le planner seul écrit `planned_downloads`, les triggers NOTIFY partent, `library_titles` suit le disque). Pas de SQL en écriture sauf demande explicite.
3. **Mémoire** : la muter sert à la maintenance (vider un cache). Ne jamais remplacer une méthode (`svc.fn = …`) : ce qui l'a capturée au démarrage (callbacks, crons, LISTEN) garde l'ancienne.
4. Jamais le domaine `Debugger` (un point d'arrêt gèle le moteur). Un long travail : le lancer sans l'attendre, revenir voir.
5. Avant d'agir sur une requête, vérifier **qui la demande** (`request_users`) : le planner ne planifie que ce qu'un demandeur admis par la politique veut. Un téléchargement manuel n'a aucun demandeur.
6. Le dépôt fait foi : lire le service avant de l'appeler. Une opération refaite souvent par le shell mérite un vrai flux (bouton, job).

Limite connue : le script peut lire la configuration (secrets), et ce qu'il renvoie part au modèle. Ne pas renvoyer `ConfigService` ni l'environnement.

## Exemple : reprendre un film mal sourcé (Runner, 2026-12-17)

1. **Lire** : requête + demandeurs + stock + job (`query`), puis rejouer la recherche de l'indexer sans rien écrire (`run`) :
   ```js
   const { assessCandidate } = require('@crn-flix/contracts');
   const planner = get('PlannerService');
   const state = await get('RequestsRepository').getMoviePlannerState(mediaId);
   const target = await planner.indexerTargetOf({ kind: 'movie', mediaId }, [state]);
   const { candidates } = await planner.indexers[0].find(target, planner.prefs, null);
   return candidates.map((c) => ({ ...c, rejected: assessCandidate(c, target, planner.prefs) }));
   ```
   La taille du fichier du stock égale à l'octet celle d'un candidat identifie la release ; les pistes réelles se lisent par l'API du player (`get('Player').jellyfin.api.get('/Items', …)`, `Fields: 'MediaStreams'`).
2. **Agir** :
   ```js
   await get('LibraryShelves').discard(imdbId);
   await get('Player').refreshLibrary();
   await get('RequestsRepository').updateStatus(mediaId, 'missing');
   get('PlannerService').runPass({ kind: 'movie', mediaId });
   ```
3. **Sans demandeur** (téléchargement manuel), la passe conclut « 0 missing » : ajouter le titre à une watchlist puis `get('AppService').runSync()` (verrouillé contre le cron) ; le planner propose alors la release conforme.

## Transposer à une autre application Node (fetchr…)

`libs/admin-shell` ne dépend de rien d'autre que Node ≥ 22 (pas de Nest, pas de crn-flix) :

1. Au démarrage, après `app.init()` : `exposeShell({ instances: () => nestInstances(app.get(ModulesContainer)), audit, query? })` (pour une app non Nest, `instances` renvoie ses propres objets nommés).
2. Embarquer le paquet dans l'image (le relais doit tourner dans le conteneur), lancer `node dist/main.js` (le relais cherche `dist/main`).
3. `claude mcp add <app> -- ssh pi docker exec -i <conteneur> node node_modules/<paquet>/dist/relay.js --name <app>`.

Pour plusieurs dépôts, extraire la lib en paquet publié (comme `@plokkke/nest-health-registry`).
