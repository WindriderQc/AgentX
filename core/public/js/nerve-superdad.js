// A single, explicit capture. Never use Web Speech, chat, or a browser
// transcription fallback for an owner phrase.
window.nerveSuperDad = function nerveSuperDad(host, onUnlocked) {
  const controller = new AbortController();
  let capture;
  const message = document.createElement('span');
  message.setAttribute('role','status');
  const start = document.createElement('button');
  const cancel = document.createElement('button');
  start.type = cancel.type = 'button';
  start.textContent = 'Déverrouiller avec SuperDad';
  cancel.textContent = 'Annuler';
  cancel.hidden = true;
  host.classList.add('ncs-bar');
  if (window.top !== window.self) {
    const link = document.createElement('a');
    link.href = location.pathname + '#sectionConfig';
    link.target = '_blank'; link.rel = 'noopener';
    link.textContent = 'Ouvrir Nerve Center pour utiliser le micro ↗';
    host.replaceChildren(link);
    return () => {};
  }
  host.replaceChildren(start, cancel, message);
  message.textContent = 'Au signal, dites « Nestor SuperDad » suivi de votre phrase secrète. Seul le service vocal de l’installation reçoit l’audio.';
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    start.disabled = true;
    message.textContent = 'Le micro exige une page sécurisée et un navigateur compatible.';
  }
  function stopTracks(attempt) {
    clearTimeout(attempt.timer);
    attempt.stream?.getTracks().forEach(track=>track.stop());
  }
  function reset(text) {
    const attempt = capture;
    capture = null;
    if (attempt) {
      if (attempt.recorder?.state === 'recording') attempt.recorder.stop();
      stopTracks(attempt);
    }
    start.disabled = false;
    start.textContent = 'Déverrouiller avec SuperDad';
    cancel.hidden = true;
    message.textContent = text;
  }
  function stop() {
    if (capture?.recorder?.state !== 'recording') return;
    start.disabled = true;
    cancel.hidden = true;
    capture.recorder.stop();
    stopTracks(capture);
  }
  async function verify(attempt) {
    stopTracks(attempt);
    if (attempt !== capture || !host.isConnected || controller.signal.aborted) return;
    message.textContent = 'Vérification par SuperDad…';
    start.disabled = true; cancel.hidden = true;
    const audio = new Blob(attempt.chunks, { type: attempt.recorder.mimeType.split(';')[0] });
    attempt.chunks.length = 0;
    if (!audio.size) return reset('Aucun son reçu. Vérifiez le micro.');
    try {
      const res = await fetch('/api/nerve-center/settings/unlock', {
        method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
        headers:{ 'X-AgentX-Settings':'1' }, body:audio,
        signal:AbortSignal.any([controller.signal, AbortSignal.timeout(45000)])
      });
      if (attempt !== capture) return;
      if (res.ok && (await res.json()).ok) {
        reset('Accès confirmé.');
        return onUnlocked();
      }
      reset(res.status===403 ? 'Phrase non reconnue. Réessayez dans quelques secondes.' :
        res.status===429 ? 'Attendez quelques secondes avant de réessayer.' :
        'Vérification vocale indisponible. Vérifiez le service VoiX.');
    } catch {
      if (attempt === capture) reset('Vérification interrompue. Vérifiez votre accès.');
    }
  }
  cancel.onclick = () => reset('Enregistrement annulé.');
  start.onclick = async () => {
    if (capture) return stop();
    const attempt = { chunks:[] };
    capture = attempt;
    start.disabled = true; cancel.hidden = false;
    message.textContent = 'En attente du micro…';
    try {
      attempt.stream = await navigator.mediaDevices.getUserMedia({ audio:true });
      if (attempt !== capture || !host.isConnected) return stopTracks(attempt);
      const recorder = attempt.recorder = new MediaRecorder(attempt.stream);
      recorder.ondataavailable = event => { if (attempt === capture) attempt.chunks.push(event.data); };
      recorder.onerror = () => { if (attempt === capture) reset('Erreur du micro. Réessayez.'); };
      recorder.onstop = () => verify(attempt);
      recorder.start();
      start.disabled = false;
      start.textContent = 'Terminer et déverrouiller';
      message.textContent = 'Parlez maintenant. Arrêt automatique après 10 secondes.';
      attempt.timer = setTimeout(stop, 10000);
    } catch { if (attempt === capture) reset('Autorisez le micro de ce navigateur, puis réessayez.'); }
  };
  const hide = () => { if (document.hidden && capture) reset('Enregistrement annulé.'); };
  document.addEventListener('visibilitychange', hide, { signal:controller.signal });
  return () => { controller.abort(); reset(''); };
};
