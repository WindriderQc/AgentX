# ImageX, un Atelier autonome dont AgentX est client

**Spécification proposée · décision à prendre avant développement.** Ce document décrit une cible.
Les chemins internes, les exemples de messages et les seuils d’acceptation ci-dessous
sont proposés. Pour le comportement installé, consulter [Images locales](LOCAL_IMAGES.md)
et [Architecture](ARCHITECTURE.md#local-images).

## 1. Décision proposée

Créer un service Node/Express `imagex/` dans le dépôt AgentX, avec son propre
processus, son image Docker, ses migrations et sa suite de tests. Le rendre
optionnel dans Compose. Garder une adresse pour les utilisateurs. Un client
`ImageXClient` dans Core présente la même capacité à Nestor, à Famille et aux
outils. L’Atelier est le premier client graphique de cette capacité.

**Le premier jalon est volontairement réduit.** Extraire l’exécution ComfyUI
derrière un contrat durable. Prouver qu’un redémarrage d’ImageX ne coupe
pas une conversation et ne lance pas un second dessin. Migrer ensuite la
propriété des opérations, la galerie et l’interface, dans cet ordre. Le
conseiller Hermes, le routage LLM et l’ordonnanceur GPU restent en place.

| Question de décision | Réponse proposée |
|---|---|
| Pourquoi changer ? | Une évolution de l’éditeur ou d’un adaptateur de rendu nécessite aujourd’hui de livrer Core. L’Atelier doit pouvoir évoluer pendant que Nestor continue à répondre. |
| Pourquoi dans le même dépôt ? | Conserver les profils, le lanceur, les contrats versionnés, les tests interservices et une seule chaîne de livraison, selon [ADR 0001](adr/0001-one-repository.md). |
| Pourquoi ne pas s’arrêter à une bibliothèque ? | Un module facilite les tests et le remplacement de l’exécuteur. Il partage toujours le processus et le cycle de redémarrage de Core. C’est la première étape et le point de repli le moins coûteux. |
| Pourquoi différer un dépôt séparé ? | Le coût de compatibilité et de publication croisée n’est justifié qu’avec des clients et équipes indépendants. Le déploiement séparé suffit pour la cible actuelle. |
| Que signifie « autonome » ? | ImageX possède son API, son journal de rendu, ses recettes et, à terme, ses opérations et fichiers. Son déploiement et ses migrations sont indépendants. Il peut servir son état et les capacités autorisées sans LLM. Tout travail sur un GPU partagé dépend de l’admission Core. |
| Quand s’arrêter ? | Si un changement d’ImageX exige toujours un redémarrage de Core, si une opération peut être soumise deux fois ou si un retrait Famille n’est plus immédiat, ne pas élargir le pilote. |

### Parcours à préserver

1. Une personne demande à Nestor Famille « Dessine une patinoire Boréal contre Rive, avec Mont et Vague sur les bandes ». Core vérifie le contexte, qualifie la scène, résout les quatre copies autorisées et produit un plan ordonné. Si un nom est ambigu, la conversation le clarifie avant tout calcul.
2. Core transmet le décor, les contraintes et un profil logique. Les PNG des quatre logos restent dans le parcours de composition. La personne voit une seule carte et peut poursuivre la conversation pendant l’attente.
3. Après réception du fond vérifié et restitution des ressources, le navigateur place les deux équipes sur la glace libre, en perspective, et les commanditaires à plat. Il indique les positions incertaines. Le montage et le fond original restent distincts.
4. Une retouche de taille ou un export ne relance aucun modèle. Le retrait d’une copie pendant l’encodage bloque cet export. Un retrait n’efface pas un PNG déjà téléchargé.
5. En parallèle, l’opérateur peut ouvrir l’Atelier privé, choisir une recette, reprendre un parent, joindre des références, inspecter le résultat ou télécharger la recette historique. Une panne du conseiller n’empêche pas l’utilisation directe de l’Atelier.

**Hors périmètre initial** — changer les modèles ou leurs contextes, rendre ComfyUI accessible aux navigateurs, introduire une deuxième file, créer des comptes publics, faire d’une conversation un projet permanent, ajouter une gestion de licences ou modifier les limites de références.

## 2. Ce qui existe et ce qui change

| Point d’appui actuel | Conséquence pour la migration |
|---|---|
| [Routes de l’Atelier](../core/routes/local-images.js), [Lab](../core/routes/image-lab.js), [conseiller](../core/routes/image-expert.js) et [bibliothèque](../core/routes/image-visuals.js) | Figer les URL et réponses visibles avec des tests de contrat avant de remplacer les appels internes. |
| [ConversationImages](../core/surfaces/household/conversation-images.js) accepte un service injecté | Première substitution possible sans changer le dialogue ni les routes de session. |
| [Service actuel](../core/src/services/images/imageService.js) et [ImageOperation](../core/models/ImageOperation.js) | Séparer validation, acceptation, suivi et exécution. La clé d’action unique, le verrou par worker, la graine résolue, la filiation et le graphe enregistré doivent survivre. |
| [File image](../core/src/services/images/workQueue.js), [observateur](../core/src/services/heavyWorkQueueMonitor.js) et [preuves](../core/src/services/heavyWorkQueueEvidence.js) | Supprimer les dépendances directes au modèle Mongo avant le transfert de propriété. Une lecture de statut ne peut jamais démarrer le moteur. |
| [Réservation](../core/src/services/images/gpuReservation.js), [reprise](../core/src/services/images/imageRecovery.js), [client ComfyUI](../core/src/services/images/comfyClient.js) | Distinguer fin du rendu, vérification des octets, restauration et libération. Le redémarrage ne doit pas transformer les travaux d’un autre propriétaire en travaux inconnus. |
| [Partages Famille](../core/src/services/images/familyVisuals.js), [scènes temporaires](../core/src/services/images/illustrationStorage.js) | Les deux mécanismes ont des durées de vie et des règles de retrait différentes. Ne pas les migrer comme des entrées ordinaires de galerie. |

### Noms et frontières

- **ImageX** est le nom du service d’image. Son nom de service Compose proposé est `imagex`. **Atelier ImageX** désigne son interface privée.
- **Conseiller imageX** désigne le profil Hermes existant. L’outil `imagex`, le plugin `agentx-imagex`, le chemin protégé `/api/agentx/imagex/studio` et les sessions de conseil gardent leur sens. Une consultation n’est jamais une commande de rendu.
- **AgentX Core** compose les demandes, applique les règles de l’appelant et arbitre les ressources. Un connecteur Hermes, OpenClaw ou MCP demeure un adaptateur selon le [contrat des capacités partagées](SHARED_AGENT_CAPABILITIES.md).
- **ComfyUI** reste un exécuteur interne sur les machines de calcul. On peut remplacer cet adaptateur sans changer l’identité d’une opération ni exposer le langage de graphes aux clients.

## 3. Architecture cible

```mermaid
flowchart LR
  B["Navigateur Atelier"] --> G["Entrée privée et contrôle d’accès Core"]
  F["Nestor Famille ou personnel"] --> G
  T["Outils et autres clients autorisés"] --> G
  G --> C["ImageXClient"]
  C --> X["ImageX API et opérations"]
  G --> A["Conseiller Hermes"]
  A --> G
  X --> J["Journal, recettes et archives ImageX"]
  C --> Q["Cluster Schedule et coordination Core"]
  Q -->|"ordre admis"| X
  X -->|"preuves et contrôle de possession"| Q
  X --> W["Adaptateur ComfyUI"]
  W --> GPU["Worker qualifié"]
  G --> S["Sessions, partages et révocations Core"]
```

Les flèches représentent des appels indépendants. Aucun des deux services ne
garde une requête HTTP ou une transaction Mongo ouverte en attendant que
l’autre termine un rendu ou lui rappelle une méthode.

| Responsabilité | Premier pilote | Cible stable |
|---|---|---|
| Dialogue, qualification, sécurité enfant, consentement et sessions | Core | Core |
| Identité de la demande, dédoublonnage et historique d’opération | Core | ImageX écrit les nouvelles opérations. Core conserve une liaison opaque par appelant et les reçus de conversation. |
| Sélection du profil et inventaire des recettes | Core fournit une sélection figée, ImageX valide sa compatibilité | ImageX propose les capacités et fige les paramètres. Core limite les choix selon le client et la politique locale. |
| Créneau, topologie, exclusivité physique, maintenance, admission, instantané des résidents, restauration, quarantaine | Core | Core, seul propriétaire. ImageX atteste la fin du calcul et la libération de la mémoire du worker sur ordre du propriétaire. |
| Autorité sur le rendu et la sortie du worker | ImageX pour les opérations déléguées | ImageX |
| Archive durable, références, vignettes, galerie, recettes historiques | Core importe une sortie vérifiée | ImageX conserve les objets privés et émet les reçus d’intégrité. |
| Bibliothèque privée et copies Famille | Core | Originaux privés dans ImageX. Copies publiées, usages, révisions et retraits dans Core. |
| Éditeur, placement, typographie et export local | Scripts actuels | Module de composition partagé dans le navigateur, consommé par Atelier et Famille. Aucun calcul GPU pour les calques. |
| Audit, consommation et calendrier | Core avec les preuves ImageX | Core agrège par opération. ImageX conserve les détails de rendu soumis à la politique de rétention. |

**Disposition proposée** — `imagex/src/api`, `imagex/src/executions`,
`imagex/src/recipes`, `imagex/src/adapters/comfy`, `imagex/src/storage`,
`imagex/public`, `imagex/tests`. Les types, schémas et exemples de contrat
sans données réelles vont dans `shared/imagex`. Le client Core vit dans
`core/src/services/images`. Extraire les utilitaires transversaux tels que
`localUrl` avant de déplacer la configuration image. Aucune importation
du code interne de Core depuis le conteneur ImageX.

## 4. Contrats entre clients et services

### Compatibilité côté utilisateur

Core garde la façade, les décisions d’accès et les anciens formats. Les URL
peuvent changer de serveur en interne sans changer dans les favoris, les
cartes ou les recettes. Le navigateur ne reçoit ni URL de worker, ni jeton
d’admission, ni chemin de stockage.

| Client | Contrat à conserver | Test de compatibilité |
|---|---|---|
| Atelier | `/images`, `/images?operation=…`, `/images/guide`, `/images/labo`, `/api/images/status`, `/workshop` sous le même préfixe API | Liens profonds, galerie, filtres, restauration du brouillon, reprise des intentions Lab. Aucun démarrage à la lecture. |
| Soumission privée | `POST /api/images/operations` avec `actionKey` rend 202 et `{ok, operation}`. `GET /api/images/studio-action` lit `X-Image-Action-Key` | La clé et l’empreinte restent en stockage de session, sans prompt ni photo. Après perte de réponse, récupérer l’ID ou afficher « Vérifier à nouveau ». |
| Opération | Sous `/api/images/operations/:id`, conserver l’état, `image`, `draft`, `details`, `export`, `export/parts/:name`, `protected-composition`, `cancel`, `archive`, `recover` | Tester méthodes, enveloppes, en-têtes, empreintes et noms de fichiers avec un ancien client. Les opérations d’administration gardent leurs restrictions. |
| Famille et personnel | `/api/voice-personas/{espace}/sessions/:sessionId/images` et ses lectures par ID. `/api/voice-personas/family/visuals` pour les copies. | Core valide espace, pack, portée et session à chaque lecture. Une session tierce ne voit ni les octets ni leur existence. Pas de flux d’aperçus privés sur un appareil Famille. |
| Conseil et outils | `/api/images/expert`, `/api/images/visuals`, outils `imagex` et `local_image`, client Hermes, exécuteur de file | Suivi par le même outil et le même ID. Vérifier les URL exactes attendues par [Hermes](../integrations/hermes/images.py) et ses [exports](../integrations/hermes/recipe_export.py). |
| Consommateurs indirects | Illustrations de plantes, scènes illustrées, peintures Famille, aperçu d’un tour accepté et reprise d’historique | Aucun appel direct à une collection déplacée. Une scène temporaire ne devient pas une peinture de fond ni une entrée de galerie. |

### API interne proposée

Préfixe `/internal/imagex/v1`, accessible uniquement sur le réseau de service.
Les données d’exemple sont fictives. Les exemples de profils sont des noms de
capacités logiques. La configuration seule rattache un profil à un modèle
installé. Les règles des modèles de conversation restent celles de Core.

| Méthode et ressource | Appelant et effet | Réponse |
|---|---|---|
| `GET /capabilities` | Core interroge versions, opérations supportées, profils, formats, limites, qualification et état de drainage. Aucune mise en mémoire de modèle. | 200 avec version et empreinte du catalogue. Absence de version commune bloque les nouvelles admissions. |
| `PUT /executions/{operationId}` | Seul le coordinateur admis peut confier un rendu. Le corps lie demande, admission et worker. | 202 si enregistré, 200 pour le reçu déjà connu, 409 si l’identité diverge. |
| `GET /executions/{operationId}` | Lecture de la phase, du numéro de révision et des preuves disponibles. | 200 ou 404. Un 404 isolé après perte de réponse ne prouve pas l’absence d’effet. |
| `GET /executions/{operationId}/snapshot` | Core lit la recette exécutée sur le worker d’origine par un canal authentifié. | Constructeur et version, graphe exact, paramètres, reçus d’entrées ordonnés, empreinte du graphe. Jamais exposé à Famille. |
| `PUT /executions/{operationId}/abort-before-submit` | Core demande de fermer le dispatch avant soumission. Une écriture conditionnelle interdit ensuite toute soumission tardive de cette identité. | Preuve durable de non-soumission, ou 409 si le droit de soumettre a déjà été consommé. Une absence d’enregistrement crée une interdiction durable. |
| `PUT /executions/{operationId}/cancellation` | Enregistrer une intention idempotente sur le dispatch exact. | 202 en attente de preuve ou 200 avec état terminal connu. |
| `GET /executions/{operationId}/output` | Import par Core dans le pilote, après vérification de l’identité et du manifeste. | Flux borné avec type, taille et SHA-256. Refus si la sortie ne correspond pas au reçu. |
| `PUT /executions/{operationId}/release` | Core demande la libération de la mémoire du worker après preuve terminale. | Reçu observable par GET. La libération du worker ne clôt pas l’admission Core. |
| `POST /operations`, `GET /operations/{id}`, `GET /operations/by-action` | Cible après transfert de propriété. Créer, suivre, retrouver par clé transmise en en-tête et portée de service. | 202 ou opération existante. 409 pour une même clé et un autre contenu. |
| `GET /operations/{id}/artifact`, `GET /operations/{id}/recipe` | Cible après transfert des archives. Core contrôle la portée avant chaque lecture. | Flux vérifié ou manifeste versionné. Pas de redirection vers le stockage. |
| `POST /assets`, `POST /assets/{id}/versions`, `GET /assets/{id}/versions/{version}` | Client privé uniquement. Téléverser, versionner, relire une référence ou un original. | Identifiant opaque, révision et empreinte. Conflit de version explicite. |

Exemple de commande interne du premier pilote, après sélection du worker.
Les références sont vides pour ce décor. L’admission est attestée séparément
par un justificatif de courte durée lié au corps et à l’appelant.

```json
{
  "contract": "imagex.execution/v1",
  "operationId": "c468c218-cfc2-44ff-bb71-bad650297383",
  "queueRequestId": "fdfa2913-d403-4f0f-a07b-90714ffdeb6b",
  "dispatchId": "a0836d68-e019-48cf-81ae-b59ba0dc8ce3",
  "admissionGeneration": 12,
  "workerId": "worker-a",
  "requestHash": "e39b33c0ca9c0a57092bbd15cd7d19db2cdc3e95ec31c93c59f018cddab31245",
  "profileId": "creation-standard",
  "recipeVersion": 1,
  "input": {
    "prompt": "A winter rink with clear ice and two blank boards",
    "width": 1024,
    "height": 1024,
    "seed": 42751,
    "references": []
  }
}
```

L’ID du chemin, celui du corps et le `jobId` ComfyUI sont identiques.
`requestHash` désigne l’identité canonique calculée à l’acceptation. ImageX
vérifie également l’empreinte de la commande résolue, qui inclut la graine
réelle et le worker. Le justificatif renouvelable ne modifie aucune de ces
empreintes. Le corps ne contient ni le texte du tour complet ni les logos.

Exemple de lecture d’une **sortie prête à importer**. Core affiche encore
« Finalisation » à ce stade.

```json
{
  "contract": "imagex.execution-receipt/v1",
  "operationId": "c468c218-cfc2-44ff-bb71-bad650297383",
  "dispatchId": "a0836d68-e019-48cf-81ae-b59ba0dc8ce3",
  "admissionGeneration": 12,
  "workerId": "worker-a",
  "revision": 6,
  "phase": "output_ready",
  "workerTerminal": true,
  "workerMemoryReleased": false,
  "graphSha256": "beecda655bdcc0e211ca5bc9daf0ad3d78e18111bc85bfdf3ae7f6cdbdec7c80",
  "output": {
    "mimeType": "image/png",
    "size": 1200000,
    "width": 1024,
    "height": 1024,
    "sha256": "8153b20c9cfab99a68a414b3a3afb11fe1535232de7252a1d704579d88a42825"
  }
}
```

### Validation et erreurs

- Pour le pilote, respecter les entrées de [l’API actuelle](LOCAL_IMAGES.md#request-and-recovery-contract). Prompt de 1 à 8 000 caractères après validation, dimensions qualifiées par profil, graine entière sûre positive ou nulle, deux références au plus en comptant le parent. Une création seule refuse les références. Refuser les champs inconnus dans les commandes internes versionnées.
- Les références internes portent un ID d’objet, un rang, une version, une empreinte, un type et une taille. Conserver séparément les empreintes de la source et de l’entrée transformée. Lire via un accès borné à cette exécution. Aucun fichier choisi par chemin client ou URL libre.
- Erreurs internes structurées avec `code`, `operationId` si connu, `phase`, `beforeAcceptance` et `nextAction`. Les actions possibles sont `correct_input`, `read_status`, `retry_archive`, `operator_recovery` ou `none`. Core traduit le message et conserve les réponses attendues par ses clients.
- Distinguer entrée invalide (400/422), appelant refusé (401/403), objet caché ou absent (404), identité ou génération périmée (409), limite de charge (429) et service indisponible (503). Seul un refus prouvé avant toute écriture autorise `beforeAcceptance: true`. Après un délai dépassé, lire le reçu de la même identité.
- Budget initial à mesurer sur le réseau interne, hors transfert des octets. Connexion en 2 s maximum, réponse de commande en 5 s, lecture d’état en 3 s. Réessayer uniquement les lectures avec temporisation progressive de 1 à 10 s et dispersion. Le délai du rendu reste celui du profil qualifié. Un délai de transport ne vaut ni annulation ni restitution.

## 5. Une demande, un seul rendu

### Séquence du pilote

```mermaid
sequenceDiagram
  participant U as Client
  participant C as Core
  participant Q as File et coordination Core
  participant X as ImageX
  participant W as ComfyUI
  U->>C: Créer avec actionKey
  C->>C: Valider, figer et enregistrer l’opération
  C->>Q: Enrôler ou rattacher la demande existante
  C-->>U: 202 et operationId
  Q->>C: Créneau et dispatch natif
  C->>Q: Obtenir l’admission, enregistrer les résidents
  C->>C: Journaliser la délégation et son identité
  C->>X: PUT execution, worker et génération admise
  X->>X: Persister l’intention et le graphe
  X->>Q: Vérifier le propriétaire courant
  X->>W: Soumettre une fois avec jobId
  C->>X: Lire le reçu du même ID
  X->>W: Observer le job original
  W-->>X: Sortie et preuve terminale
  C->>X: Lire la recette figée et vérifier la sortie
  C->>C: Archiver et vérifier le manifeste
  C->>X: Libérer la mémoire du worker
  X-->>C: Preuve de libération
  C->>Q: Restaurer, vérifier et restituer les ressources
  C->>C: Publier le résultat terminal
  U->>C: Lire l’opération puis le PNG
```

Ce schéma décrit un dessin explicitement demandé. Les lectures répétées
sont condensées. La restitution reste obligatoire après toute mutation,
y compris en cas d’échec ou d’annulation prouvée.

### Invariants techniques

1. **Identité.** Conserver l’unicité de `actionKey` et la portée incluse dans l’empreinte actuelle. Deux appels concurrents identiques obtiennent la même opération. Un corps différent ne produit aucun travail. Une demande de variation explicite crée une nouvelle clé. Une graine omise reste omise dans l’empreinte, sa valeur tirée n’est enregistrée qu’une fois. La recette, le parent, les références ordonnées, la politique de texte et les contraintes de calques font partie du contrôle de cohérence.
2. **Un seul chemin de file.** Un dessin ordinaire crée une seule entrée dans [Cluster Schedule](HEAVY_WORK_QUEUE.md). Une commande déjà lancée par la file reprend les identifiants `queueRequestId` et `dispatchId` vérifiés. Une illustration opportuniste qui ne peut pas commencer immédiatement ne se transforme pas en dessin différé.
3. **Un seul propriétaire.** Chaque opération conserve le mode choisi et la version de contrat à l’acceptation. Un changement de configuration n’affecte que les nouvelles clés. Une transition atomique conditionnelle et un index unique par emplacement de worker départagent les concurrents. Les alias physiques, les consommateurs GPU et les fenêtres de maintenance restent vérifiés par Core.
4. **Admission réelle.** Le créneau ne suffit pas. Avant tout déchargement, Core persiste le relevé exact des résidents. Avant un transfert au worker, une soumission, une annulation ou une libération, ImageX vérifie l’opération, le dispatch, la génération et la possession auprès de Core. Si Core est inaccessible, observer seulement les effets existants. Ne jamais prendre le contrôle par simple expiration.
5. **Soumission.** ImageX conserve le graphe autorisé et son empreinte, les reçus des entrées et une intention de soumission durable avant l’appel externe. Une seule transition peut autoriser cet appel. Après perte d’accusé, observer la file et l’historique du même `jobId`. L’absence de preuve impose une intervention, même si le processus a pu tomber juste avant l’envoi. Cette règle privilégie l’absence de doublons au redémarrage automatique.
6. **Publication.** Une sortie ComfyUI seule ne constitue pas un succès. Vérifier type, dimensions, taille, empreinte et rattachement du fichier. Vérifier la libération de mémoire du worker puis les empreintes, contextes, durées de vie et placements des résidents restaurés. Core enregistre le résultat et la preuve de restitution. La file réconcilie ensuite son reçu terminal, sans dépendance circulaire avec l’état présenté au client.
7. **Redémarrage.** Remplacer la mise à jour globale des travaux actifs dans `imageService.initialize()` par un traitement limité au propriétaire et à sa génération. Une opération distante reste suivie par lecture. Toute écriture tardive d’un ancien propriétaire est refusée. Un fichier existant ou une réponse de santé ne lève aucune quarantaine.

### Trois barrières avant le pilote

**Perte de l’accusé de délégation.** Core persiste l’intention et son
empreinte avant le PUT. Si la reprise observe un ID absent, obtenir le reçu
de non-soumission décrit ci-dessus avant toute clôture. ImageX sérialise
l’interdiction, l’acceptation et le passage à la soumission sur la même
clé unique. Un PUT retardé se heurte alors à cette interdiction. Une
preuve de non-soumission ne dispense pas de restaurer une machine déjà
modifiée. En l’absence de preuve, le travail reste protégé.

**Recette historique.** Pour un dessin durable, Core vérifie le relevé
du graphe exécuté, les entrées et le constructeur selon les règles de
[recipeExport](../core/src/services/images/recipeExport.js). Il persiste
`operation.execution` avant publication. En cas d’échec, conserver la
sortie, réessayer exclusivement la lecture et l’import du relevé de ce job.
La libération des ressources suit son cours si la fin du calcul est prouvée.
Les scènes temporaires gardent leur règle de minimisation.

**Récupération après perte de possession.** L’identité de l’exécution
reste immuable. Lorsque le worker atteste la fin du job d’origine, Core
adopte la récupération par la [procédure native](../core/src/services/images/imageRecovery.js).
Le justificatif de reprise, distinct de l’admission initiale, lie le
propriétaire, le job, le worker et la génération de récupération. Il
autorise uniquement la lecture et la libération ciblée, jamais une nouvelle
soumission. Core vérifie sa possession à chaque effet et restaure ensuite
les résidents. Une mutation avant soumission sans preuve terminale suit
la procédure native de rapprochement, sans fabriquer une fin de job.

### Passage au service propriétaire des opérations

Avant le lot 5, constituer le registre depuis toutes les clés historiques
et encore en vol de `ImageOperation`. Suspendre brièvement les acceptations
pendant le rattrapage final, comparer cardinalités, empreintes et conflits,
puis basculer tous les écrivains, y compris le mode intégré. Chaque nouvelle
clé réserve atomiquement un ID, une portée, une empreinte, un propriétaire
et sa génération dans ce registre Core. Une clé déjà connue retourne
toujours au même propriétaire, même après retour arrière. Une ancienne
version qui contournerait le registre ne peut plus accepter de commandes.

ImageX accepte la commande et son événement « à enrôler » dans une même écriture
durable. Core récupère les événements par curseur, soumet la clé stable à
sa file, confirme l’association et avance son curseur. Un arrêt entre
soumission et confirmation retrouve l’entrée par sa clé. Le mécanisme
d’événements transporte des faits, sans choisir de GPU ni de créneau.
Une demande déjà émise par Cluster Schedule rattache directement le
dispatch vérifié, sans événement de nouvel enrôlement.

La réponse à une commande cible contient aussi `operationRevision` et
`executionOwner` pour le client interne. Le transport des événements est
au moins une fois. Le consommateur ignore les doublons par couple
`(operationId, operationRevision)`, vérifie la continuité du curseur et
relit l’opération en cas de trou. Il confirme le dernier événement validé,
jamais un lot entier dont une entrée a échoué. Une erreur persistante est
isolée par opération, visible dans le tableau d’exploitation. Le redémarrage
d’un consommateur ne réinitialise pas son curseur.

Core expose à ImageX un contrôle interne de possession lié à l’exécution,
et un reçu de restauration consultable par dispatch. L’appelant du service
ne peut pas marquer la restauration comme faite. ImageX ne rend l’opération
terminale qu’après rapprochement de la sortie et du reçu Core. L’observateur
de file lit alors l’état par `ImageXClient`. Une lecture qui expire laisse
l’état précédent en attente. Aucun chemin ne lit directement les collections
de l’autre processus.

## 6. Pannes et comportement visible

| Situation | Action de l’opérateur ou du système | Présentation et preuve attendue |
|---|---|---|
| ImageX absent avant écriture | Désactiver les nouvelles commandes distantes. Le mode intégré ne prend de nouvelles clés que si l’exploitation l’a choisi explicitement. | « Création indisponible ». Chat et fichiers déjà accessibles continuent selon leur propriétaire. |
| Coupure entre acceptation et réponse 202 | Lire la liaison et le reçu par clé. Si la liaison est en cours, garder l’action verrouillée. | « Je vérifie la demande en cours ». Aucun changement d’outil ou de worker. |
| Arrêt avant admission, demande déjà enregistrée | L’observateur rapproche le journal et la file. Il ne crée une entrée absente qu’après preuve qu’aucun dispatch n’a commencé. | Même carte, même ID, une réservation au plus. |
| Accusé de ComfyUI perdu ou worker inaccessible | Rechercher le travail original et son historique. Conserver la réservation et la protection si le caractère terminal est inconnu. | État `unknown`, détails côté opérateur. Aucune nouvelle soumission automatique. |
| Annulation | Avant lancement, annuler l’entrée par sa révision. Après lancement, cibler uniquement le job lié. Si l’exécuteur ne peut pas prouver la cible, attendre sa fin. | « Annulation demandée » jusqu’à preuve terminale. Une sortie tardive ne ressuscite pas une opération annulée. |
| Sortie obtenue mais archive indisponible | Protéger l’original, terminer la restitution si le job est terminal, puis permettre uniquement la reprise d’archive sur la même sortie après restauration. | `archive_failed`. L’action « Réessayer l’archivage » ne contacte jamais le point de soumission. |
| Échec de restitution ou perte de génération | Maintenir l’exclusion et passer par le propriétaire natif de la récupération. Relire l’inventaire, le journal et les preuves. | Aucun succès, bouton de génération bloqué pour la ressource concernée. |
| ImageX redémarre pendant une conversation | Core continue le texte. Les cartes suivent leur propre ID. Réabonnement des aperçus privés si possible. | La perte d’un aperçu ne supprime ni la carte ni le résultat final. |
| Une copie Famille est retirée ou une scène expire | Revalider la version ou l’époque, rejeter l’ancienne lecture, purger les caches volatils et invalider l’export en préparation. | Retirer le calque invalidé. Ne pas le remplacer silencieusement par une nouvelle version. |

Les phases publiques existantes restent lisibles, de `queued`, `accepted`,
`reserving`, `generating`, `archiving` et `restoring` jusqu’à `completed`,
`failed`, `cancelled`, `archive_failed` ou `unknown`. Conserver le sens
de `runtimeRestored` et la différence entre un refus avant effet et une
issue inconnue. Pour l’utilisateur, « Terminé » exige un original vérifié
et la restitution effective.

## 7. Données, partage et sécurité

### Stockage et migration

| Objet | Identité et règle de conservation | Vérification de bascule |
|---|---|---|
| Journal d’exécution ImageX | Index unique sur l’opération. Conserver dispatch, génération, worker, révision monotone, étapes, empreinte de commande et preuves terminales. | Les lectures après arrêt retrouvent le bon propriétaire. Une révision ancienne ne peut pas écraser une preuve plus récente. |
| Opération durable | ID et clé historique inchangés. Conserver paramètres résolus, filiation, association au conseiller, politique de texte, graphe versionné, sortie, erreur et mesures. | Relire la même recette et la même graine. Vérifier que les listes ne chargent pas les blobs. |
| Archives et références | Objets immuables et vérifiés, jamais de chemin fourni par un client. Conserver l’original, les entrées transformées et les références du parent. | Comparer SHA-256, longueurs, type, dimensions, manifeste et export des versions historiques. Ne pas reconstruire une ancienne recette avec le générateur actuel. |
| Visuels privés | Révisions distinctes et demande de mutation idempotente. L’archivage masque l’original dans le sélecteur sans casser les anciennes recettes. | Comparer la liste, l’ordre des versions, les miniatures, les usages et les anciens liens. |
| Copies Famille | Core conserve les copies PNG assainies, leur ID public opaque, l’usage, la révision active et le retrait. | Un original absent ou ImageX indisponible ne doit pas bloquer un retrait. Aucun ID d’original privé dans la liste Famille. |
| Scènes illustrées | Durée limitée et époque de session imposées par Core. Conservation temporaire séparée des dessins explicitement demandés. | Test de fin de session, expiration, conservation explicite et sortie tardive. Zéro apparition dans la galerie durable ou les peintures ambiantes avant conservation. |
| Projets de composition | Au départ, calques éditables uniquement dans la boîte de dialogue et téléchargement local du PNG. | Fermer le montage conserve le fond. Un projet persistant demanderait une décision distincte sur les révocations et la rétention. |

Le premier pilote écrit uniquement dans son propre journal. Utiliser la même
technologie MongoDB, avec un compte et une base ou des collections réservées.
Aucun montage en écriture simultanée de la même archive. Pour chaque lot
historique, établir un manifeste figé, copier vers une destination temporaire,
vérifier chaque objet, puis publier atomiquement l’index de lecture. Conserver
les anciennes références en lecture seule jusqu’à un exercice de restauration
et une décision de retrait. Un objet incohérent bloque son lot.

### Politique d’accès

- L’entrée privée valide l’appelant avant de transmettre la portée. Les appareils limités à Famille restent filtrés avant tout proxy, y compris sur les alias, exports, miniatures, événements et nouvelles routes. Un nouvel accès direct au conteneur depuis le LAN est exclu.
- Authentifier les deux sens des échanges internes avec une identité de service et un justificatif borné à une audience, une opération, un usage et une échéance. Vérifier intégrité, génération, portée et expiration. Rotation par chevauchement court des clés de vérification. Les libellés d’appelant servent à l’audit. Aucun secret de service dans le navigateur.
- Pour les copies Famille, lire la dernière révision puis vérifier activité, version et usage avant de servir miniature ou image. Revalider avant peinture et après encodage. Réponses privées sans cache. Une indisponibilité ne doit pas autoriser un ancien partage.
- Les calques fidèles restent des fichiers de composition. Une référence envoyée au modèle est une autre action avec ses propres limites. Préserver les textes exacts, les zones protégées, le canal de consultation du conseiller et la distinction entre original et export aplati.
- Respecter la [rétention des scènes Famille](LOCAL_IMAGES.md#family-scene-retention), dont l’expiration après dix minutes d’inactivité. Conserver le mécanisme de fin d’époque et vérifier aussi la suppression des sorties temporaires sur le worker. Les journaux de preuve restent sans image.
- Les traces normales contiennent identifiants techniques, phase, durée, taille et code d’erreur filtré. Exclure prompts, conversations, noms privés, corps de requêtes, octets, jetons et adresses du parc. La télémétrie agrégée n’utilise pas les identifiants comme étiquettes de séries.

## 8. Expérience utilisateur et exploitation

### Dans l’Atelier et dans Nestor

| Moment | Atelier privé | Nestor Famille |
|---|---|---|
| Avant génération | Afficher les capacités disponibles, différencier « Guider le rendu » de « Conserver le logo exact », expliquer les limites avant le dépôt. | Résoudre les noms prononcés ou écrits. En cas d’ambiguïté, proposer uniquement les copies accessibles. |
| En attente | Afficher l’état réel de la file, éviter une heure de début si le créneau reste incertain. Permettre la consultation des archives. | Une confirmation courte, une carte, aucun détail du parc. Une nouvelle question n’interrompt pas le dessin accepté. |
| Calcul | Afficher les aperçus autorisés et l’annulation ciblée. Une reconnexion suit la même opération. | Signaler le dessin en cours, sans exposer le flux privé. Ne pas ouvrir automatiquement un éditeur par-dessus une autre activité. |
| Résultat | Accès distincts à l’original, au parent, aux calques, à l’export et à la recette. Proposer « Nouvelle variation » comme action explicite. | Afficher le dessin puis le montage automatique si le tour est encore actif. Permettre « Ouvrir avec les logos » sur la carte active. Conserver la distinction entre original et montage. |
| Service partiellement indisponible | Expliquer ce qui reste accessible. Si seul le conseil est en panne, garder la création directe. Si l’archive répond seule, garder le téléchargement autorisé. | Expliquer l’attente sans prétendre avoir vu l’écran. Le chat reste utilisable. Une illustration opportuniste manquée reste discrète. |

Préserver les chaînes françaises et anglaises, le parcours clavier, le focus
du dialogue, l’état annoncé aux lecteurs d’écran et les commandes tactiles.
À 390 px et 1 440 px, le même projet exporte la même image à la définition
du fond. Les dimensions de la fenêtre ne font pas partie de la recette.
Pour les scènes sur glace, tester les cas sans bandes détectables, les
personnages de chaque côté et une moitié entièrement encombrée.

### Livraison du service

- Ajouter le service facultatif à Compose, à la configuration par profil, aux deux lanceurs et au mécanisme de maintenance bornée. Fournir un Dockerfile, un verrou de dépendances, un compte non privilégié, un contrôle de santé, un volume de travail borné et une règle de sauvegarde. Les profils sans images doivent encore démarrer sans ce conteneur.
- Servir les fichiers de l’Atelier sous des chemins versionnés derrière la même origine. Garder les URL publiques existantes et les politiques de cache des données privées. Servir les deux versions d’actifs nécessaires pendant une transition. Le module de composition de Famille peut être empaqueté séparément du reste de l’Atelier.
- Déployer par configuration de capacité, d’abord `embedded`, ensuite `remote-executor`, enfin `remote`. Un mode de comparaison autorise uniquement validation et calcul de plan sans effet. La sélection du mode est côté serveur et figée pour une opération. Une version incompatible n’entraîne jamais de repli automatique sur un second moteur.
- `GET /health/live` indique que le processus répond. `GET /health/ready` distingue lecture, acceptation, exécution et drainage. Un worker occupé ne rend pas le processus défaillant. Aucune sonde ne charge un modèle ni ne lance un rendu.
- Pour mettre à jour ImageX, arrêter les nouvelles admissions de ce service, laisser se terminer les travaux appartenant à la version courante, vérifier l’absence de protection incertaine, déployer ImageX seul et réouvrir progressivement l’accès. En cas d’arrêt brutal, rapprocher les journaux avant réouverture. Une migration incompatible exige un déploiement en plusieurs versions avec lecteur rétrocompatible.
- Conserver séparément la révision de Core, celle d’ImageX, la version du contrat, le catalogue de capacités et la recette réellement exécutée. Tester les couples N et N−1 pendant la période de migration. Les évolutions additives restent en v1. La suppression d’un champ requis impose une autre version.

Clés de configuration proposées pour le pilote, à intégrer au catalogue de
configuration et à documenter dans les modèles de déploiement du produit.

| Clé | Propriétaire | Comportement |
|---|---|---|
| `IMAGEX_MODE` | Core | `embedded` par défaut, `remote-executor` puis `remote` après qualification. Valeur inconnue refusée au démarrage. |
| `IMAGEX_INTERNAL_ORIGIN` | Core | Origine fixe sur le réseau interne, requise en mode distant. Aucun remplacement par le corps de la requête. |
| `IMAGEX_CLIENT_SCOPES` | Core | Liste fermée de parcours éligibles. Liste vide par défaut. Les opérations déjà acceptées gardent leur propriétaire. |
| `IMAGEX_CONTRACT_MAJOR` | Core et ImageX | Version majeure attendue, vérifiée à la connexion et lors d’une mise à jour. |
| `IMAGEX_COORDINATOR_ORIGIN` | ImageX | Accès aux vérifications de possession et reçus Core uniquement. |
| `IMAGEX_WORKER_CATALOG` | ImageX | Référence à un manifeste approuvé, avec profils, versions de recettes, limites et workers. Une empreinte en désaccord bloque les nouveaux ordres concernés. |
| `IMAGEX_STORE_ROOT` | ImageX | Racine de stockage privée. Son indisponibilité bloque les écritures. Les chemins de volumes et secrets de service sont fournis par l’installation. |

### Observabilité et seuils proposés

Un tableau « Images » relie l’opération à sa file, son exécution, son
archive et sa restitution. Afficher les taux de refus, attentes par cause,
durées de validation, transfert, préparation, génération, archivage et
restauration, nombre de travaux incertains, retard du journal et taille du
stockage temporaire. Mesurer la disponibilité du chat séparément.

| Critère de passage | Cible de conception à mesurer |
|---|---|
| Unicité | Zéro soumission supplémentaire dans chaque scénario de perte de réponse et de concurrence. |
| Isolation | Zéro octet restitué hors portée. Aucun téléchargement après un retrait survenu avant la validation finale. |
| Restitution | Toute opération annoncée réussie dispose d’une archive ou d’un résultat temporaire vérifié, du retour des résidents et d’une preuve de libération. Toute incertitude maintient l’exclusion. |
| Déploiement | Trois redémarrages d’ImageX en environnement isolé, sans redémarrage de Core, interruption du flux de conversation de contrôle ni nouveau rendu. |
| Coût du découpage | Sur au moins 100 acceptations simulées par variante, à charge identique, surcoût p95 du contrôle inférieur à 250 ms hors octets, file, inférence et GPU. Publier médiane, p95 et taille de l’échantillon. |
| Qualité | Pour les corpus fixes, mêmes empreintes d’originaux et de recettes historiques. Pour un moteur de navigateur identique, égalité des pixels du montage de référence. Une nouvelle génération se juge aussi visuellement. |

Ces objectifs restent à mesurer avant une bascule de production.
Une alerte immédiate signale un doublon, une fuite de portée ou une
restitution douteuse. Le journal d’exploitation précise le propriétaire
à contacter et l’identité à rapprocher. Une alerte ne déclenche jamais
une nouvelle génération.

## 9. Plan de migration et retour arrière

Chaque lot livre une capacité vérifiable indépendamment. Aucun lot ne
nécessite d’activer le suivant. Conserver un sélecteur côté serveur et
tester le retour arrière avant d’augmenter la part du trafic.

| Lot | Travail et dépendances | Preuve exigée avant progression | Retour arrière |
|---|---|---|---|
| 0 · Contrats | Capturer des cas synthétiques, clients actuels, inventaire des lecteurs directs, schémas et durées de référence. | Les clients actuels lisent toujours les fixtures. Les refus et les accès croisés sont couverts. | Aucun changement de chemin d’exécution. |
| 1 · Adaptateur intégré | Isoler l’interface d’exécution dans Core. Injecter l’adaptateur existant. Isoler la lecture des preuves pour le moniteur et la file. | Un seul appel au faux worker par clé. Les tests de reprise après arrêt passent encore. | Revenir au câblage initial avant toute écriture par le service distant. |
| 2 · Exécuteur ImageX | Ajouter le service, son journal, les contrôles de possession, le transport borné des références et l’adaptateur ComfyUI. Brancher uniquement un profil de test. | Tests de panne sur worker simulé, puis un rendu autorisé avec son reçu complet. Comparer à la même recette en mode intégré. | Fermer l’admission distante, achever ou réconcilier ses opérations, choisir le mode intégré pour les seules nouvelles clés. |
| 3 · Pilote Atelier | Activer la création explicite privée, puis les modifications avec parent et références. Conserver la lecture des anciennes archives dans Core. | Parité de sélection, contraintes, progression, annulation, intégrité des originaux et téléchargement historique. | Désactiver le routage du pilote. Conserver le lecteur de reçus distants et la reprise d’archive. |
| 4 · Clients Nestor | Activer d’abord les dessins personnels, ensuite Famille, puis les illustrations opportunistes et les outils. Vérifier les restrictions avant d’activer chaque client. | Même dialogue et même carte pendant les coupures. Aucune référence privée dans la portée Famille. Politique de rétention et annulation intactes. | Désactiver le client concerné. Un appel en vol continue avec son propriétaire d’origine. |
| 5 · Opérations et stockage | Activer le registre de liaisons et le journal d’événements. Transférer les nouvelles écritures. Copier les archives historiques par lots contrôlés. | Aucun accès Mongo croisé, inventaire des ID et empreintes complet, relecture de sauvegarde et de recette ancienne. | Suspendre les nouvelles écritures distantes. Maintenir le lecteur distant pour les ID déjà migrés. Ne jamais écraser l’ancienne archive par une copie partielle. |
| 6 · Interface autonome | Servir l’Atelier depuis ImageX derrière la façade existante. Partager le module de composition. Livrer le service seul. | Les favoris et clients N−1 fonctionnent. Les redémarrages préservent le chat et les opérations. | Restaurer le routage des ressources statiques en gardant les contrats et archives déjà migrés. |
| 7 · Retrait contrôlé | Mesurer l’absence de trafic sur l’adaptateur intégré, identifier les consommateurs restants et documenter l’exploitation. | Deux cycles de livraison compatibles, aucune opération sans propriétaire, approbation de la suppression et sauvegarde relue. | Tant que la suppression n’a pas eu lieu, revenir au dernier couple de versions compatibles. |

### Procédure en cas de régression

1. Geler les nouvelles acceptations du segment en cause. Conserver les demandes en cours, leur version, leurs identifiants et tous les journaux.
2. Lister les opérations avant et après acceptation, les jobs observés par le worker, les admissions et les sorties non importées. Ne jamais assimiler un service inaccessible à une file vide.
3. Réconcilier avec les autorités d’origine. Seul le propriétaire natif peut restituer les GPU et lever une protection. En cas de doute, conserver la protection et escalader.
4. Revenir au dernier mode compatible pour les nouvelles clés. Maintenir le lecteur historique et le chemin de récupération par ID. Une écriture postérieure à la bascule reste chez son propriétaire.
5. Vérifier santé, alias de modèles, anciens liens, sessions Famille, état des résidents, compte des artefacts et absence de double soumission. Enregistrer les preuves dans le journal privé de l’installation.

## 10. Plan de validation reproductible

Les tests par défaut utilisent des images synthétiques, un faux ComfyUI,
un coordinateur simulé, une base jetable et un répertoire temporaire. Les
tests avec modèle ou GPU passent séparément par la [file Core](HEAVY_WORK_QUEUE.md),
avec une identité stable, un créneau, l’autorisation applicable et les
contrôles natifs. Aucun exemple ci-dessous ne donne une autorisation de calcul.

| ID | Injection ou geste | Assertion bloquante |
|---|---|---|
| C01 | Envoyer deux créations concurrentes avec la même clé et une graine omise. Répéter en modifiant la recette. | Un seul ID, une seule graine, une seule soumission. Le corps modifié reçoit 409. |
| C02 | Couper la réponse après écriture, puis après admission et après l’envoi du graphe. Redémarrer successivement les deux services. | Retrouver le même job ou afficher l’incertitude. Aucun second appel de soumission. |
| C03 | Simuler deux dispatchers, une ancienne génération et deux URL visant le même GPU. | Un seul propriétaire réel. Les ordres périmés n’ont aucun effet. |
| C04 | Annuler avant et après acceptation du worker, puis livrer un statut tardif en désordre. | Aucune annulation globale. La progression ne régresse pas et un résultat final ne change pas d’identité. |
| C05 | Interrompre l’archive, corrompre un octet, reprendre après restauration. | Aucun fichier corrompu servi, seule la sortie originale peut être importée. Compteur de rendus inchangé. |
| C06 | Faire échouer le retour d’un résident ou la libération mémoire du worker. | Pas de succès annoncé. Ressource protégée jusqu’à preuve de reprise native. |
| C07 | Ouvrir le même ID depuis une autre session, un appareil Famille et un accès privé autorisé. | Matrice d’accès identique à la référence pour chaque route, export, image, miniature et aperçu. |
| C08 | Retirer une copie pendant le téléchargement, le rendu du canevas puis l’encodage du PNG. | Le calque retiré ne passe pas à l’export. Aucun remplacement par une version différente. |
| C09 | Déclencher une illustration lorsque la machine est occupée, puis faire expirer l’époque avant la sortie d’une autre illustration. | Aucun report en file d’un essai opportuniste. Aucun fichier temporaire visible après expiration. |
| C10 | Relire un parent, deux références, un texte exact, un calque transparent et une recette de chaque version supportée. | Même filiation et mêmes empreintes. Le troisième apport est refusé. Aucun graphe externe arbitraire accepté. |
| C11 | Rejouer la patinoire sur fond fixe, sur deux largeurs, puis retirer un logo. | Les deux équipes évitent les obstacles du corpus, les deux sponsors restent sur les bandes. Une exportation par largeur, aucun calcul supplémentaire. |
| C12 | Couper le conseiller, puis ImageX, pendant un flux texte et pendant l’ouverture d’un ancien dessin. | Les conversations indépendantes continuent. Les états distinguent service indisponible, opération en cours et historique accessible. |
| C13 | Présenter la même clé avant, pendant et après la bascule. Revenir à N−1 avec un travail distant ouvert, une écriture récente et une copie incomplète. | Un seul ID et un seul rendu par clé. Le client N−1 utilise le registre. La copie partielle ne devient jamais la source. |
| C14 | Tester un profil sans ImageX et un service en drainage avec absence de worker. | Démarrage de Core sans conteneur facultatif. Aucune inférence lors des sondes ni des visites de page. |

**Corpus de départ.** Utiliser deux fonds synthétiques de 1 024 × 1 024,
un décor avec obstacles et un décor vide, quatre logos alpha de proportions
différentes, une paire de références PNG et JPEG dont une avec parent,
un manifeste altéré et une scène temporaire. Figer les identités de test
et la version du navigateur. Mesurer séparément admission sans octets,
transfert des deux références, dessin contrôlé et réouverture sans GPU.
Conserver les données privées et les reçus opérationnels hors du dépôt.

Points d’entrée existants à réutiliser, après installation des dépendances
de test et avec une base jetable pour les parcours navigateur.

```sh
node --test core/surfaces/household/test/family-logo-layout.test.js core/surfaces/household/test/family-composer.test.js
node core/tests/browser/familyLogoJourney.cjs
node core/tests/browser/familyVisualJourney.cjs
node core/tests/browser/imageWorkshopJourney.cjs
node core/tests/browser/imageLabJourney.cjs
node core/tests/browser/imageLetteringJourney.cjs
node core/tests/browser/imageReferenceInspectionJourney.cjs
node core/tests/browser/imageVisualJourney.cjs
node core/tests/browser/nestorImagePresentationJourney.cjs
```

Ces parcours vérifient les clients existants. Le lot 0 ajoute les doubles
de service, les contrôles de compatibilité, les compteurs d’effets et les
injections de panne C01 à C14. Les contrôles de livraison doivent ensuite
démarrer Compose avec et sans le profil, vérifier le drainage et exercer
un redémarrage indépendant.

## 11. Première tranche à examiner

**Prochaine PR de code recommandée** — extraire les appels au worker de
`runOperation` dans un adaptateur injecté et conserver le seul mode intégré.
Introduire une interface de lecture des preuves déjà utilisées par Core.
Ajouter un faux worker déterministe qui peut perdre son accusé après avoir
enregistré le job. Le test C02 doit compter exactement un envoi après
redémarrage et lecture de reprise. Ne modifier ni les routes, ni les
collections, ni les services Compose dans cette première PR.

Trois décisions sont volontairement reportées jusqu’aux résultats du pilote.

| Décision | Valeur proposée pour avancer | Motif de réexamen |
|---|---|---|
| Exposer l’API à un second client indépendant | Uniquement par un adaptateur autorisé de Core | Un besoin concret impose des identités externes, des quotas ou un fonctionnement hors Core. |
| Transférer les originaux historiques | Lecture chez le propriétaire d’origine, import vérifié par lots | La restauration d’un lot et la non-régression des anciens liens sont démontrées. |
| Supprimer le mode intégré | Le conserver comme mode explicite pendant la qualification | Parité fonctionnelle, compatibilité N−1, absence de consommateurs résiduels et accord du propriétaire. |
