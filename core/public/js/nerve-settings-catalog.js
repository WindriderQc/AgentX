// Display policy for new conversations. Core resolves engines and runtime grants.
// No installation data or saved state lives in this module.
(function (root) {
  'use strict';
  const labels = {
    profileContext: 'Profil personnel', historyContext: 'Historique', memoryContext: 'Souvenirs sélectionnés',
    recapContext: 'Résumé confirmé', knowledgeContext: 'Documents approuvés', householdContext: 'Routines et famille',
    reviewContext: 'Conseils de la revue', recapDraft: 'Brouillon de résumé', backgroundReview: 'Revue après réponse',
    deepReview: 'Revue approfondie', historyBudgetTokens: 'Budget de l’historique', reviewDelaySeconds: 'Délai de revue (s)',
    inferenceProfile: 'Profil d’inférence', intervalSeconds: 'Intervalle des illustrations (s)', turns: 'Échanges par illustration',
    size: 'Format des illustrations'
  };
  const scopes = { nestor: 'Nestor', family: 'Famille', images: 'Illustrations', playground: 'Playground' };
  const explicit = 'HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY';
  const local = 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY';
  const family = 'HOUSEHOLD_FAMILY_CONVERSATION_BACKEND';
  const personal = 'HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND';
  const relay = 'HOUSEHOLD_CONVERSATION_RELAY_ENABLED';
  const tools = 'HOUSEHOLD_FAMILY_TOOLS';
  const priority = 'HOUSEHOLD_HERMES_VOICE_PRIORITY', guardian = 'HOUSEHOLD_SPOKEN_RELAY_HOST';
  const features = {
    [explicit]: ['Entrée explicite', 'Hermes personnel et OpenClaw reçoivent le texte du tour. Les apports automatiques de Core sont écartés. La mémoire native reste distincte. Famille conserve son rappel local.'],
    [local]: ['Sources protégées locales', 'Si activé, AgentX devient le seul moteur autorisé pour ces tours. Les anciens fils natifs ne sont pas convertis. La relève vocale du navigateur est désactivée.'],
    [personal]: ['Moteur personnel', 'Choix par défaut pour les nouveaux fils personnels. Un choix explicite admissible peut le remplacer.'],
    [family]: ['Moteur familial', 'Le profil Hermes dédié exige un relais local et des droits distincts. Les sessions existantes gardent leur moteur.'],
    [priority]: ['Priorité vocale de Nestor', 'Si le serveur principal est occupé, un gardien local disponible peut répondre sans outils. Avec la disposition locale et l’historique autorisés, il peut reprendre jusqu’à deux échanges vérifiés du fil personnel.'],
    [relay]: ['Relais de conversation', 'Famille utilise un rappel lié au texte et au tour. Un redémarrage peut invalider un rappel en cours.'],
    [tools]: ['Droits de Famille', 'Les préférences réduisent la liste admise. Une case cochée ne confère aucun droit supplémentaire. Certains outils se lient seulement au tour.'],
    HOUSEHOLD_FAMILY_WAITING_REACTIONS: ['Réactions d’attente', 'Le mode observe classe sans parler. Seul on autorise une réaction vocale sur un tour admissible.'],
    HOUSEHOLD_FAMILY_PROMPT_PRIME: ['Préparation du tour vocal', 'Nécessite un historique actif et un hôte libre. Le démarrage dépend du tour.'],
    HOUSEHOLD_BROWSER_STT_FALLBACK: ['Relève vocale du navigateur', 'Le mode personal exclut Famille. La reconnaissance du navigateur peut transmettre du son hors du réseau local.'],
    HOUSEHOLD_VOICE_WARMUP: ['Préchauffage OpenClaw', 'Ce réglage ne pilote pas le démarrage de VoiX.'],
    HOUSEHOLD_BRAIN_ENABLED: ['Revue initiale', 'La préférence de chaque espace prime sur le défaut. Le moteur détermine ensuite quels tours sont admissibles.'],
    HOUSEHOLD_BRAIN_FAMILY: ['Revue initiale de Famille', 'Ne s’applique par défaut que si la revue générale est activée.'],
    HOUSEHOLD_PERSONAL_FAMILY_MEMORY_READ: ['Notes familiales dans Nestor', 'Droit de lecture à sens unique. Il ne garantit pas une injection dans la conversation.'],
    HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: ['Météo préparée', 'Exige Data, une préparation récente et la permission source_read.'],
    VOIX_SPOKEN_CONTROLS_ENABLED: ['Commandes parlées', 'Valider séparément micro, transcription, son, interruption et reprise sur appareil.'],
    TRANSCRIPTIONS_ENABLED: ['Transcriptions longues', 'Le service et une réservation de calcul restent nécessaires.'],
    MEMORY_REVIEW_MODE: ['Revue mémoire', 'Le mode apply permet des écritures contrôlées. Le mode automatique et les autorisations des candidats restent distincts.'],
    MEMORY_REVIEW_AUTOMATION_MODE: ['Application automatique', 'Exige safe, le mode serveur apply et la politique native. Une synthèse en échec reste à vérifier.'],
    LOCAL_IMAGES_CONFIG: ['Atelier d’images', 'Distinguer la génération manuelle et les illustrations de conversation. Vérifier le résultat et le reçu de restitution du calcul.'],
    GRAPHYSX_CENTER_URL: ['Centre GraphysX', 'Le chargement de la page, la connexion au Centre et la confirmation d’une nouvelle révision sont trois observations distinctes.'],
    GRAPHYSX_VOCABULARY_URL: ['Vocabulaire GraphysX', 'Requis pour préparer une proposition de changement du monde.'],
    AGENTX_EXPERIMENT_REVIEW: ['AutoResearch', 'La comparaison personnelle présente un témoin synthétique. Elle ne lance aucune recherche ni promotion.'],
    BACKUP_SCHEDULE_ENABLED: ['Sauvegarde Core', 'Vérifier séparément la sauvegarde, sa réplication hors hôte et la restauration.'],
    BACKUP_INTERVAL_MS: ['Intervalle de sauvegarde', 'Seule une chaîne cron explicitement vide sélectionne l’intervalle. Un cron absent prend le défaut quotidien.'],
    FINANCE_INBOX_SCHEDULE_ENABLED: ['Collecte financière interne', 'Vérifier le travail Operations avant toute activation pour éviter une double collecte.'],
    ROUTE_RESOLVER_SHADOW: ['Routage comparatif', 'Observe un autre choix sans changer la route sélectionnée.'],
    AGENTX_RUNTIME_BRIDGES_ENABLED: ['Ponts de services', 'Le contrôle des pins surveille la dérive. Le modèle et son contexte restent gérés par Core.'],
    AGENTX_OPENCLAW_RETIRED: ['Retrait d’OpenClaw', 'Les anciennes variables ne prouvent pas que le service est accessible.'],
    DATA_BACKGROUND_JOBS_ENABLED: ['Collectes Data', 'Les flux dépendent de ce service et de leurs propres options. Vérifier la fraîcheur de chacun.'],
    LIVEDATA_EC_WEATHER_PREPARE_ENABLED: ['Préparation météo Data', 'La préparation par Data alimente la conversation si les conditions de Famille sont satisfaites.'],
    BENCHMARK_HARNESS_ENABLED: ['Courtier Benchmark', 'Un courtier configuré ne réserve aucune ressource. La file Core et l’admission native restent obligatoires.']
  };
  const options = {
    [personal]: ['agentx','hermes','auto','opencode','openclaw'], [family]: ['agentx','hermes','openclaw'],
    HOUSEHOLD_BROWSER_STT_FALLBACK: ['true','personal','false'],
    HOUSEHOLD_FAMILY_WAITING_REACTIONS: ['off','observe','on'],
    MEMORY_REVIEW_MODE: ['shadow','review','apply'], MEMORY_REVIEW_AUTOMATION_MODE: ['off','shadow','safe']
  };
  const consequences = {
    [explicit]: 'Revoir les apports de contexte, pièces jointes, cartes, observations ArtX et illustrations. Retirer cette restriction peut élargir les données confiées au moteur natif.',
    [local]: 'Réévaluer les deux moteurs et la relève vocale. Prévoir de nouveaux fils AgentX si les moteurs natifs deviennent inadmissibles.',
    [relay]: 'Vérifier la disponibilité du profil Hermes de Famille avant la bascule.',
    [tools]: 'Revalider les droits familiaux et les outils liés au tour.',
    [family]: 'Vérifier le profil familial, la séparation des droits et le Gardien.',
    [personal]: 'Vérifier le contexte transmis et la disponibilité du moteur sur un nouveau fil.',
    historyContext: 'Le budget d’historique et la préparation du prochain tour dépendent de ce choix.',
    backgroundReview: 'Le délai et la revue approfondie dépendent de la revue après réponse.',
    inferenceProfile: 'Un choix infonuagique peut transmettre du contexte au fournisseur sélectionné.'
  };
  const help = {
    profileContext: 'Ajoute les préférences du profil au contexte de Playground.',
    historyContext: 'Fournit les échanges précédents au moteur. La transcription est conservée séparément.',
    memoryContext: 'Permet à Core de chercher les souvenirs pertinents pour la réponse.',
    recapContext: 'Ajoute le résumé confirmé pour reprendre la conversation.',
    knowledgeContext: 'Cherche des passages dans les documents permis pour cet espace.',
    householdContext: 'Ajoute les renseignements familiaux et les routines permis pour cet espace.',
    reviewContext: 'Propose les corrections de la revue au prochain tour.',
    recapDraft: 'Permet de demander un brouillon local. La rédaction manuelle reste possible.',
    backgroundReview: 'Prépare des observations après la réponse. La désactivation arrête les nouveaux travaux et écarte les résultats en cours.',
    deepReview: 'Permet une réflexion plus longue avant les observations personnelles.',
    historyBudgetTokens: 'Limite la portion de l’historique familial transmise en jetons estimés.',
    reviewDelaySeconds: 'Retarde la revue pour donner priorité au prochain tour.',
    inferenceProfile: 'Choisit les rôles locaux ou infonuagiques pour la voix personnelle. Les travaux acceptés gardent leur profil.',
    turns: 'Nombre d’échanges dans la fenêtre utilisée pour proposer une image.',
    intervalSeconds: 'Temps minimal entre deux propositions d’image.',
    size: 'Dimensions proposées par l’atelier d’images actif.'
  };
  const context = ['historyContext','memoryContext','recapContext','knowledgeContext','householdContext','reviewContext'];
  const setting = (list, key) => list.find(x => x.name === key);
  function build(data, reports, jobs, extra = {}) {
    const items = [], policy = data.policy;
    const env = reports.flatMap(s => s.variables.map(v => ({ ...v, service: s.service, reported: s.reported !== false && v.state !== 'unknown' })));
    const get = key => setting(env, key);
    const yes = key => get(key)?.value === 'true';
    const prefs = (scope, key) => data.scopes.find(s => s.name === scope)?.fields.find(f => f.key === key);
    const why = (item, reason, depends, unavailable = false) => Object.assign(item, {
      reason, depends, state: unavailable ? 'Indisponible' : 'Inactif'
    });
    const blocked = policy.local || policy.explicit;
    const depends = policy.local ? local : !policy.explicit ? explicit : !yes(relay) ? relay
      : !get(guardian)?.set ? guardian : null;
    for (const v of env) {
      const k = v.name, spec = features[k], hidden = v.secret || v.redacted;
      const value = !v.reported ? 'Inconnu' : hidden ? v.set ? 'Défini · valeur masquée' : 'Non défini'
        : v.value ?? v.default ?? v.fallback ?? 'Non défini';
      const choices = options[k] || (['true','false'].includes(v.default ?? v.fallback) ||
        [explicit,local,relay].includes(k) ? ['true','false'] : null);
      const row = { id: v.service + '/' + k, key: k, title: spec?.[0] || k, section: 'technical',
        feature: !!spec, source: v.service, value, initial: v.secret ? 'Masqué' : v.default ?? v.fallback ?? 'Non défini',
        desc: spec?.[1] || v.description || 'Consulter le contrat du service.',
        origin: v.forwarded ? 'Environnement transmis par Compose. Une surcharge installée peut le remplacer.' : 'Surcharge de déploiement du service.',
        effect: 'Après recréation du service. Vérifier sa révision, sa santé et la valeur relue.',
        undo: 'Restaurer la déclaration précédente à sa source puis recréer le service.',
        state: !v.reported ? 'Inconnu' : value === 'false' || value === 'off' ? 'Inactif' :
          value === 'true' ? 'Actif' : v.state === 'off' ? 'Inconnu' : 'Partiel',
        plan: v.reported && !hidden && !v.secret && !/URL|PATH|HOST|KEY|MODEL|JSON|CREDENTIAL|TOKEN|PASSWORD|SECRET|COOKIE|URI|HASH|AUTH|DSN/.test(k)
          && (choices || /^\d+(\.\d+)?$/.test(String(value))) ? { choices, before: v.value, set: v.set } : null };
      const originLabel = !v.reported ? 'Sans relevé' : !v.set ? 'Variable absente' :
        v.state==='custom' ? 'Valeur fournie' : 'Valeur fournie identique au défaut';
      row.origin = originLabel+' · '+row.origin;
      if (hidden) row.origin += ' Les valeurs privées se gèrent exclusivement à la source.';
      row.comparable = !!row.plan && (v.set || !!choices?.includes(value));
      row.simulate = v.service === 'core' && [local,explicit,relay,personal,family,'HOUSEHOLD_BROWSER_STT_FALLBACK'].includes(k);
      if (v.service === 'rag') row.href = '#sectionRag';
      if (k.startsWith('OPS_WATCH_')) row.href = '#sectionOpsWatch';
      if (k.startsWith('GRAPHYSX_') && get('GRAPHYSX_CENTER_URL')?.set) row.href = '/graphysx';
      if (k === 'GRAPHYSX_CENTER_URL' && v.reported && !v.set) why(row,'Le Centre requiert une adresse configurée.',null,true);
      if (k === 'AGENTX_EXPERIMENT_REVIEW' && yes(k)) row.href = '/dad/experiments';
      if (k.startsWith('BACKUP_')) row.href = '/backup';
      if (k.startsWith('VOIX_')) row.href = '/voice-lab';
      if (k.startsWith('HOUSEHOLD_')) row.href = '/voice';
      if (k === priority && v.reported && value === 'true') {
        if (depends && !get(depends)?.reported) row.state = 'Inconnu';
        else if (depends) why(row,'Cette condition empêche le relais vocal personnel.',depends);
        else Object.assign(row, { state: 'Utilisable', reason: 'La disponibilité du gardien est vérifiée à chaque demande admissible.' });
      }
      if (k === 'HOUSEHOLD_FAMILY_TOOLS' && !v.set && v.reported) row.state='Inactif';
      if (k === 'BACKUP_INTERVAL_MS' && extra.backup?.anchor === 'cron')
        why(row,'Le calendrier cron a priorité sur cet intervalle.', 'backup');
      if (k === 'HOUSEHOLD_VOICE_WARMUP' && (blocked || yes('AGENTX_OPENCLAW_RETIRED'))) why(row,
        'Le préchauffage natif est court-circuité.', policy.local ? local : policy.explicit ? explicit : 'AGENTX_OPENCLAW_RETIRED');
      if (policy.local && [family,personal,'HOUSEHOLD_BROWSER_STT_FALLBACK',relay].includes(k)) why(row,'La règle locale a priorité.',local);
      if (!policy.local && k === family && !policy.familyReady) why(row,'Profil ou rappel familial indisponible.',relay,true);
      if (k === personal && policy.personal === 'unavailable') why(row,'Moteur personnel indisponible.',null,true);
      if (k === 'MEMORY_REVIEW_AUTOMATION_MODE' && value === 'safe' && get('MEMORY_REVIEW_MODE')?.value !== 'apply')
        why(row,'Le mode serveur ne permet pas l’application.', 'MEMORY_REVIEW_MODE');
      if (k === 'HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT' && yes(k) && get('LIVEDATA_EC_WEATHER_PREPARE_ENABLED')?.value === 'false')
        why(row,'La préparation météo est désactivée dans Data.', 'LIVEDATA_EC_WEATHER_PREPARE_ENABLED');
      if (k === 'HOUSEHOLD_FAMILY_PROMPT_PRIME' && prefs('family','historyContext')?.value === false)
        why(row,'Historique familial coupé.', 'family/historyContext');
      if (k === 'FINANCE_INBOX_SCHEDULE_ENABLED' && yes(k) && jobs?.jobs.some(j => j.id === 'finance-inbox' && j.enabled)) {
        row.state = 'Partiel'; row.reason = 'Deux collecteurs possibles. Vérifier Operations avant tout changement.'; row.depends = 'jobs/finance-inbox';
      }
      items.push(row);
    }
    const presentation = { id: 'display', key: 'presentationCompanion', title: 'Affichage contextuel', section: 'features',
      source: 'Nestor', initial: 'Décoché par visite', value: 'Choix du navigateur', state: 'Utilisable', href: '/voice',
      desc: 'Le compagnon et les illustrations exigent un fil Hermes personnel conservé et admissible. Les pages demandées directement restent distinctes.',
      effect: 'Au prochain tour admissible dans ce navigateur.' };
    if (policy.local) why(presentation,'La politique actuelle empêche le démarrage du compagnon et des illustrations.',local);
    else if (policy.explicit) Object.assign(presentation, {
      state: 'Partiel', depends: explicit, value: 'Disposition vocale locale sur demande',
      reason: 'Dans un fil personnel Hermes principal conservé, le navigateur peut regrouper les cartes vocales. Aucun partage de la vue avec Hermes. Les illustrations restent désactivées.'
    });
    items.push(presentation);
    items.push({ id: 'artx', key: 'ArtX', title: 'ArtX en veille', section: 'features', source: 'Affichage', initial: '2 min visibles', value: 'Selon la veille',
      desc: 'La veille plein écran peut demander un choix silencieux toutes les 15 minutes au plus. Le navigateur doit confirmer le dessin. La remontée dans le tour personnel est distincte.',
      state: 'Partiel', href: '/voice', depends: 'display' });
    for (const scope of data.scopes) {
      const name = scope.name;
      if (scope.unavailable) items.push({ id:name, key:name, title:scopes[name], source:scopes[name], section:'features', state:'Indisponible',
        reason:'Lecture des préférences impossible. Les valeurs sauvegardées restent inconnues.' });
      for (const f of scope.fields) {
        const k = f.key, row = { id:name + '/' + k, key:k, title:labels[k] || f.title || k, section:'features', source:scopes[name],
          value:f.value, initial:f.initial, field:f, scope:name, revision:scope.revision, desc:help[k] || f.description || 'Paramètre de l’atelier d’illustration.',
          origin:(f.overridden ? 'Valeur enregistrée' : 'Défaut du service') + ' · révision ' + scope.revision,
          effect:'Au prochain tour admissible, sans redémarrage.', undo:'Reprendre la valeur précédente dans Historique ou rétablir le défaut.',
          state:f.value === false ? 'Inactif' : 'Actif' };
        if (f.unavailable) why(row,'Droit absent dans le catalogue de cet espace.', tools,true);
        else if (name === 'images' && blocked) why(row,'Échantillonnage bloqué. Modifier la cadence ne le réactive pas.', 'display');
        else if (name === 'nestor' && k === 'historyContext' && policy.personal === 'hermes'
            && !depends && yes(priority) && f.value === true)
          Object.assign(row, { state:'Partiel', depends:priority, reason:'Le relais vocal local peut reprendre deux échanges vérifiés si l’affichage contextuel est coché et la vue libre. Core ne transmet pas cet historique à Hermes.' });
        else if (name === 'nestor' && context.includes(k) && (policy.personal === 'opencode' ||
            policy.explicit && ['hermes','openclaw'].includes(policy.personal)))
          why(row,'Préférence conservée, apport écarté sur le moteur personnel par défaut.',policy.personal === 'opencode' ? personal : explicit);
        else if (name === 'nestor' && ['hermes','opencode'].includes(policy.personal) && f.group === 'background')
          why(row,'Le moteur personnel exclut la revue après réponse.',personal);
        else if (k === 'historyBudgetTokens' && !prefs(name,'historyContext')?.value) why(row,'Historique désactivé.',name + '/historyContext');
        else if (['reviewDelaySeconds','deepReview'].includes(k) && !prefs(name,'backgroundReview')?.value)
          why(row,'Revue après réponse désactivée.',name + '/backgroundReview');
        else if (k==='tool_family_cards_read' && !prefs(name,'householdContext')?.value)
          why(row,'Le contexte familial est désactivé.',name+'/householdContext');
        else if (k.startsWith('tool_') && f.value) { row.state = 'Partiel'; row.depends = tools; row.effect = 'Une autorisation reste soumise au contexte du tour.'; }
        items.push(row);
      }
    }
    for (const job of jobs?.jobs || []) items.push({ id:'jobs/'+job.id, key:job.id, title:job.name || job.id, source:job.owner, section:'jobs',
      job, scope:'jobs', revision:jobs.revision, value:job.enabled, initial:'Horaire natif', href:job.owner === 'core' ? '/backup' : '/automations',
      state:job.stale ? 'Inconnu' : !job.enabled ? 'Inactif' : job.state === 'failed' ? 'Indisponible' : job.state === 'unknown' ? 'Inconnu' : 'Actif',
      reason:job.stale ? 'Relevé périmé ou source inaccessible.' : job.enabled && ['failed','unknown'].includes(job.state) ? 'Vérifier le dernier reçu avant toute reprise.' : '',
      desc:'Dernier état · '+job.state+' · Prochaine échéance · '+(job.nextRunAt || 'aucune')+' · Dernier succès · '+(job.lastSuccessAt || 'inconnu'),
      effect:'Concerne les prochains départs. Les travaux acceptés conservent leur suivi.', undo:'Rétablir la cadence ou la pause après relecture de l’état natif.' });
    for (const [id,title,href,value,desc] of [
      ['voice','Service vocal','/voice-lab',Number.isFinite(extra.voice?.vadThreshold) && Number.isFinite(extra.voice?.queueTimeoutSeconds) && 'VAD '+extra.voice.vadThreshold+' · file '+extra.voice.queueTimeoutSeconds+' s','Paramètres de démarrage de VoiX. La lecture du service ne valide ni le microphone ni l’écoute.'],
      ['pin','Profil Hermes et pin Core','/models',extra.pin?.pin?.context && extra.pin.pin.context+' jetons','Contexte configuré du profil personnel. L’allocation réelle se vérifie séparément.'],
      ['watch','Surveillance des opérations','#sectionOpsWatch',extra.watch?.settings && (extra.watch.settings.enabled ? (extra.watch.scheduled ? 'Planifiée' : 'En attente') : 'Désactivée'),
        'Modifier la fréquence, la langue et l’activation dans la section Surveillance de Nerve Center. Seule une vérification planifiée confirme la prise en charge.'],
      ['retention','Conservation des sauvegardes','/backup',Number.isSafeInteger(extra.retentionDays) && (extra.retentionDays ? extra.retentionDays+' jours' : 'Illimitée'),
        'La durée se gère dans Sauvegardes. Le stockage et la réplication relèvent du déploiement.'],
      ['routing','Routage des modèles','#sectionRouting',null,'Comparer les hôtes, priorités et routes de repli dans la section native.'],
      ['cluster','Pins et capacité','#sectionCluster',null,'Gérer les modèles par hôte et vérifier la dérive après changement.'],
      ['backup','Politique de sauvegarde','/backup',extra.backup?.anchor,'Le cron prime sur l’intervalle. Vérifier la date du dernier succès et la restauration séparément.']
    ]) items.push({ id, key:id, title, source:'Services', section:'features', href, value:value || 'Voir le service',
      state:!value ? 'Inconnu' : id === 'watch' ? (extra.watch.settings.enabled ? (extra.watch.scheduled ? 'Actif' : 'Partiel') : 'Inactif') : 'Utilisable', desc, effect:value ? 'Lecture de la configuration confirmée.' : 'Vérifier dans la console native.' });
    for (const dest of data.destinations || []) items.push({
      id:'services/'+dest.href, key:dest.id, title:dest.label, source:dest.group, section:'services',
      value:dest.embedded ? 'Éditeur intégré' : 'Nouvel onglet', state:'Inconnu', href:dest.href, dest,
      desc:'Cette console conserve ses propres validations et confirmations. Sa disponibilité se vérifie à l’ouverture.',
      effect:'Les modifications faites dans la console suivent son historique et ses règles de retour.'
    });
    return items;
  }
  root.NerveSettingsCatalog = { build, consequences, scopes };
})(window);
