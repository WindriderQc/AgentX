'use strict';

// The examples are actual utterances. Never translate a command the recognizer
// does not understand. Only the surrounding labels follow the language setting.
(function expose(root) {
  const capture = root.AgentXVoiceCapture;
  const screen = root.NestorScreenCommands;
  const englishActions = {
    expand: 'Enlarge content', shrink: 'Reduce content', textBigger: 'Larger text', textSmaller: 'Smaller text',
    close: 'Hide content', show: 'Show content again', previous: 'Previous item', next: 'Next item',
    first: 'First item', last: 'Last item', scrollDown: 'Scroll down', scrollUp: 'Scroll up', openTab: 'Open a tab'
  };

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function mount({ toolbar, sceneBar, family, language, phrases, switcher, signal }) {
    const dialog = element('dialog', 'voice-help');
    dialog.id = 'voiceCommandHelp';
    dialog.setAttribute('aria-labelledby', 'voiceCommandHelpTitle');
    const header = element('header'), title = element('h2'), close = element('button', 'voice-help-close', '×');
    title.id = 'voiceCommandHelpTitle';
    close.type = 'button';
    close.autofocus = true;
    close.onclick = () => dialog.close();
    header.append(title, close);
    const body = element('div', 'voice-help-body');
    dialog.append(header, body);
    document.body.append(dialog);
    const triggers = [];
    function trigger(host, compact = false) {
      if (!host) return;
      const button = element('button', 'button voice-help-trigger');
      button.type = 'button';
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-controls', dialog.id);
      const icon = element('span', 'voice-help-icon', '?');
      icon.setAttribute('aria-hidden', 'true');
      const label = element('span', compact ? 'sr-only' : '');
      button.append(icon, label);
      button.onclick = open;
      triggers.push({ button, label });
      host.append(button);
    }
    trigger(toolbar);
    trigger(sceneBar?.querySelector('.avatar-scene-actions'), true);
    function labels() {
      const text = language.value === 'en' ? 'Voice help' : 'Aide vocale';
      for (const { button, label } of triggers) { button.title = text; label.textContent = text; }
    }
    labels();
    language.addEventListener('change', labels, { signal });
    signal.addEventListener('abort', () => {
      dialog.close();
      dialog.remove();
      for (const { button } of triggers) button.remove();
    }, { once: true });

    function section(title, note) {
      const area = element('section'), list = element('dl');
      area.append(element('h3', '', title));
      if (note) area.append(element('p', '', note));
      area.append(list);
      body.append(area);
      return (label, examples) => {
        const row = element('div'), words = element('dd');
        for (const phrase of examples) words.append(element('span', '', phrase));
        row.append(element('dt', '', label), words);
        list.append(row);
      };
    }

    function open() {
      if (dialog.open) return;
      const en = language.value === 'en';
      dialog.lang = en ? 'en' : 'fr';
      title.textContent = en ? 'Voice commands' : 'Commandes vocales';
      close.setAttribute('aria-label', en ? 'Close help' : 'Fermer l’aide');
      body.replaceChildren(element('p', 'voice-help-intro', en
        ? 'Say one phrase at a time. After transcription, Nestor acts without asking the language model.'
        : 'Dites une phrase à la fois. Après transcription, Nestor agit sans consulter le modèle de langage.'));
      const listening = section(en ? 'Listening' : 'Écoute et veille', en
        ? 'Standby keeps the microphone on. Tap the Pause button to turn it off.'
        : 'En veille, le micro reste actif. Pour le couper, touchez le bouton Pause.');
      listening(en ? 'Wake Nestor' : 'Réveiller Nestor', ['Hey Nestor', 'Eille Nestor', 'Oh Nestor', 'Ah Nestor', 'Yo Nestor']);
      listening(en ? 'Enter standby' : 'Mettre en veille', capture.STANDBY_PHRASES);
      listening(en ? 'Stop a reply' : 'Interrompre la réponse', ['Stop', 'Arrête', 'Silence', 'Tais-toi', 'Arrête de parler', 'Stop talking']);
      listening(en ? 'Open this guide' : 'Ouvrir cette aide', [en ? 'Hey Nestor, voice help' : 'Hey Nestor, aide vocale']);
      listening(en ? 'Close this guide' : 'Fermer cette aide', [en ? 'Hey Nestor, close help' : 'Hey Nestor, ferme l’aide']);

      if (family) listening(en ? 'Current activity with the local guardian' : 'Activité avec le Gardien local',
        [en ? 'What is Big Brain doing?' : 'Que fait Big Brain ?']);

      const images = section(en ? 'Pictures' : 'Photos et illustrations', en
        ? 'Use the first three commands in the photo frame. In standby, say “Hey Nestor” before the command.'
        : 'Les trois premières commandes s’utilisent dans le cadre photo. En veille, ajoutez « Hey Nestor » avant la commande.');
      images(en ? 'Previous photo' : 'Photo précédente', ['Recule']);
      images(en ? 'Next photo' : 'Photo suivante', ['Avance']);
      images(en ? 'Leave the frame' : 'Quitter le cadre', ['Hey Nestor', en ? 'Close' : 'Ferme']);
      images(en ? 'Save the current illustration' : 'Conserver l’illustration affichée', [en ? 'Keep this image' : 'Garde cette image']);

      if (!family) {
        const video = section('YouTube', en
          ? 'With the video player open, you can control playback in fullscreen too.'
          : 'Une fois le lecteur ouvert, ces commandes fonctionnent aussi en plein écran.');
        video(en ? 'Choose from the list' : 'Choisir dans la liste',
          en ? ['Play the second one in full screen', 'Back to the list'] : ['Joue la deuxième en plein écran', 'Retour à la liste']);
        video(en ? 'Playback' : 'Lecture', en ? ['Pause', 'Resume'] : ['Pause', 'Continue']);
        video(en ? 'Video volume' : 'Son de la vidéo', en
          ? ['Volume up', 'Volume down', 'Mute the video', 'Unmute the video']
          : ['Monte le son', 'Baisse le son', 'Coupe le son', 'Remets le son']);
        video(en ? 'Change position' : 'Se déplacer',
          en ? ['Go back 30 seconds', 'Skip forward 10 seconds'] : ['Recule de 30 secondes', 'Avance de 10 secondes']);
        const members = switcher();
        const team = members && members.filter((agent, i) => members.findIndex(x => x.agentId === agent.agentId) === i);
        const targets = team?.filter(({ name, agentId }) => agentId !== 'main'
          && root.ConversationTeam.spokenHandoff(`Nestor, passe-moi ${name}`, team, 'main')?.agentId === agentId
          && root.ConversationTeam.spokenHandoff(`Bonne nuit ${name}`, team, agentId)?.agentId === 'main');
        if (targets?.length) {
          const handoff = section(en ? 'Team' : 'Équipe', en
            ? 'Switch from Nestor, then say good night to the current agent to return.'
            : 'Depuis Nestor, demandez un agent. Pour revenir, dites bonne nuit à l’agent en cours.');
          for (const { name } of targets) handoff(name, [`Nestor, passe-moi ${name}`, `Bonne nuit ${name}`]);
        }
        const actions = section(en ? 'On screen' : 'Contenu à l’écran', en
          ? 'With content in the workspace, say a built-in phrase or one of your saved shortcuts. In standby, add “Hey Nestor” first.'
          : 'Avec un contenu dans l’espace de travail, utilisez ces phrases ou vos raccourcis enregistrés. En veille, commencez par « Hey Nestor ».');
        const own = phrases();
        for (const [key, action] of Object.entries(screen.ACTIONS)) {
          const extra = own.filter(item => item.action === key).map(item => item.phrase);
          actions(en ? englishActions[key] : action.label, [...action.examples, ...extra]);
        }
      }
      dialog.showModal();
      body.scrollTop = 0;
    }

    function localControl(text, { followup = true } = {}) {
      const rest = capture.addressedText(text);
      if (rest === null && !followup) return null;
      const words = capture.controlWords(rest ?? text);
      if (['aide vocale', 'voice help'].includes(words)) open();
      else if (dialog.open && ['ferme l aide', 'close help'].includes(words)) dialog.close();
      else return null;
      return { action: 'voice-help', addressed: rest !== null };
    }
    return { open, localControl, close: () => dialog.close() };
  }
  root.NestorVoiceHelp = { mount };
})(window);
