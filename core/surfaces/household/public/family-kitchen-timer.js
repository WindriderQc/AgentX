/* Core owns the deadline and claims; this view only counts down its projection. */
(function () {
  'use strict';
  const ROOT = '/api/family/kitchen-timer';
  const ALERT_WINDOW_MS = 60_000;
  function mount({ host, api, getLanguage, surface = 'family' }) {
    const panel = document.createElement('aside');
    panel.className = 'family-kitchen-timer';
    panel.hidden = true;
    const label = document.createElement('span'), digits = document.createElement('strong'), status = document.createElement('span');
    const track = document.createElement('div');
    track.className = 'family-kitchen-timer-track';
    track.setAttribute('aria-hidden', 'true');
    label.className = 'family-kitchen-timer-label';
    status.setAttribute('role', 'status');
    panel.append(label, digits, track, status);
    host.append(panel);

    let timer, observedAt, missed = false, pending = false, audio, alerting = false, lastAlertAttempt;
    const estimatedNow = () => timer.serverNow + Math.max(0, performance.now() - observedAt);
    const ready = () => audio?.state === 'running';
    const english = () => getLanguage() === 'en';
    async function unlock() {
      try {
        const Context = window.AudioContext || window.webkitAudioContext;
        if (Context && !audio) audio = new Context();
        if (audio?.state === 'suspended') await audio.resume();
      } catch { /* Keep the visible expiry if audio is unavailable. */ }
    }
    const alive = () => panel.isConnected;
    const events = new AbortController();
    document.addEventListener('pointerdown', unlock, { capture: true, signal: events.signal });
    document.addEventListener('pointerup', unlock, { capture: true, signal: events.signal });
    document.addEventListener('keydown', unlock, { capture: true, signal: events.signal });
    // An audio-enabled kiosk can play without a gesture. Ordinary browser tabs
    // may need the first pointer/key gesture instead; do not claim until ready.
    void unlock();

    function ring() {
      // Schedule all three pulses on the timer's own audio clock, alongside speech.
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      const first = audio.currentTime + 0.02;
      const spacing = 0.33, duration = 0.19, peak = 0.55;
      oscillator.type = 'triangle';
      oscillator.frequency.value = 1320;
      gain.gain.value = 0;
      for (const offset of [0, spacing, 2 * spacing]) {
        const at = first + offset;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(peak, at + 0.012);
        gain.gain.setValueAtTime(peak, at + 0.13);
        gain.gain.linearRampToValueAtTime(0, at + duration);
      }
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(first);
      oscillator.stop(first + 2 * spacing + duration);
    }
    async function alertOnce() {
      const priority = timer.alertPriority;
      if (priority && priority.surface !== surface && timer.serverNow < priority.until) return;
      if (alerting || !ready() || document.hidden || timer.alertClaimed
        || timer.serverNow - timer.endsAt > ALERT_WINDOW_MS || lastAlertAttempt === timer.id) return;
      alerting = true;
      const id = timer.id;
      try {
        const { claimed } = await api(ROOT + '/alert', { method: 'POST', body: JSON.stringify({ id, surface }) });
        lastAlertAttempt = id;
        if (claimed && alive() && timer.id === id && ready()) ring();
      } catch { /* Never ring unless Core confirmed the one-time claim. */ }
      finally { alerting = false; }
    }
    function draw() {
      if (!timer || timer.state === 'idle') { panel.hidden = true; return; }
      const now = estimatedNow(), finished = timer.state === 'finished', expired = now >= timer.endsAt;
      if (finished && now - timer.endsAt > ALERT_WINDOW_MS) { panel.hidden = true; return; }
      const en = english();
      panel.hidden = false;
      label.textContent = en ? 'Kitchen timer' : 'Minuterie';
      const remainingMs = Math.max(0, timer.endsAt - now);
      const left = Math.ceil(remainingMs / 1000);
      const percent = Math.min(100, remainingMs / (timer.durationSeconds * 10));
      panel.style.setProperty('--timer-remaining', Number.isFinite(percent) ? percent.toFixed(2) + '%' : '0%');
      const two = n => String(n).padStart(2, '0');
      const hours = Math.floor(left / 3600), rest = two(Math.floor(left % 3600 / 60)) + ':' + two(left % 60);
      digits.textContent = hours ? hours + ':' + rest : rest;
      const state = missed ? (en ? 'Connection lost' : 'Connexion perdue')
        : expired && !finished ? (en ? 'Confirming with Core…' : 'Confirmation en cours…')
        : finished ? (en ? 'Finished' : 'Terminée') : '';
      if (status.textContent !== state) status.textContent = state;
      panel.dataset.state = missed ? 'offline' : finished ? 'finished' : 'running';
    }
    function apply(value) {
      if (!alive() || !value || !Number.isFinite(value.serverNow) || (timer && value.serverNow < timer.serverNow)) return;
      timer = value; observedAt = performance.now(); missed = false;
      draw();
      if (timer.state === 'finished') void alertOnce();
    }
    async function refresh() {
      if (pending || !alive()) return;
      pending = true;
      try { apply(await api(ROOT, { cache: 'no-store' })); }
      catch { missed = true; draw(); }
      finally { pending = false; }
    }
    let lastPoll = 0;
    const interval = setInterval(() => {
      if (!alive()) {
        events.abort();
        clearInterval(interval);
        if (audio && audio.state !== 'closed') void audio.close().catch(() => {});
        return;
      }
      draw();
      const due = timer?.state === 'running' && estimatedNow() >= timer.endsAt;
      if (performance.now() - lastPoll >= (due ? 600 : 5000)) { lastPoll = performance.now(); void refresh(); }
    }, 250);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); }, { signal: events.signal });
    void refresh();
    return { apply };
  }
  window.FamilyKitchenTimer = { mount };
})();
