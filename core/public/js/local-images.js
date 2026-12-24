'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const ACTIVE = ['queued', 'accepted', 'reserving', 'generating', 'archiving', 'restoring'];
  const statuses = { queued: 'Image queued. It will start when its slot is free.', accepted: 'Request recorded.', reserving: 'Preparing the GPU and the services that share it.',
    generating: 'Generating…', archiving: 'Archiving the original…', restoring: 'Returning resources to their usual services…',
    completed: 'Image ready, original archived and resources returned.', cancelled: 'Generation cancelled.', failed: 'Generation failed.',
    unknown: 'Uncertain state: recover this operation before a new request.', archive_failed: 'Image computed; its archiving must be resumed.' };
  let config, workshop, operation, origin = 'generation', pollTimer, selectedReference = null;
  let draftEpoch = 0, referenceEpoch = 0, pendingSubmit = false, history = [], shownDetails = null, guideReference = null;
  const detailsCache = new Map();
  let exportEpoch = 0, starting = true;
  let draftExpert = null;
  const mp = pixels => `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(pixels / 1e6)} MP`;
  const dimensions = (w, h) => `${w} × ${h} px · ${mp(w * h)}`;
  const display = globalThis.AgentXImageWorkshopDisplay;
  const busy = () => pendingSubmit || ACTIVE.includes(operation?.state) || operation?.state === 'unknown';
  const pending = globalThis.AgentXImagePending.mount({
    api, busy, onOperation: op => show(op, 'generation'), onChange: controls
  });
  const locked = () => starting || busy() || pending.blocked();
  const constraints = globalThis.AgentXImageConstraints?.mount({
    getContext: () => ({ locked: locked(), prompt: $('image-prompt').value, textPolicy: textPolicy?.getValue({ draft: true }) }),
    onChange: () => { ++draftEpoch; draftExpert = null; queueMicrotask(controls); }
  });
  const textPolicy = globalThis.AgentXImageTextPolicy?.mount({
    getContext: () => ({ locked: locked(), prompt: $('image-prompt').value, constraints: constraints?.getValue({ draft: true }) }),
    onChange: () => { ++draftEpoch; draftExpert = null; queueMicrotask(controls); },
    onAdvice: () => expert?.planTexts()
  });
  const projectContext = () => ({ operation, details: shownDetails, locked: locked() });
  const textEditor = globalThis.ImageTextEditor?.init({ getContext: projectContext });
  const visuals = globalThis.ImageVisualLibrary?.init({ editor: textEditor, getContext: projectContext });
  if (visuals) {
    document.querySelectorAll('a[href="#image-visual-library"]').forEach(link => {
      link.addEventListener('click', event => { event.preventDefault(); visuals.open(); });
    });
    if (location.hash === '#image-visual-library') visuals.open();
  }
  const imageCompare = globalThis.ImageCompare?.init({ getContext: () => ({ operation, details: shownDetails, locked: locked() }) });
  const protectedComposition = globalThis.ImageProtectedComposition?.init({ getContext: () => ({ operation, details: shownDetails, locked: locked() }) });
  let followDefaults = false, viewingQueuedRecipe = false;
  const recipe = id => workshop?.profiles.find(p => p.id === id) || config?.profiles.find(p => p.id === id);
  const currentRecipe = () => recipe($('image-profile').value);
  let creation = null;
  const genericSizes = [...$('image-size').options].map(option => {
    const [width, height] = option.value.split(',').map(Number);
    return { width, height, ratio: display.ratio(width, height) };
  });
  const referenceCount = () => (selectedReference ? 1 : 0) + $('image-references').files.length + (guideReference ? 1 : 0);
  function recipeProblem() {
    const p = currentRecipe();
    if (!p?.creationOnly) return '';
    if (referenceCount()) return 'This recipe creates from text only. Choose an editing recipe or remove the references.';
    const [width, height] = $('image-size').value.split(',').map(Number);
    return display.fits(p, width, height, workshop?.dimensions) ? '' : 'Choose a supported size for this recipe.';
  }
  const references = globalThis.AgentXImageReferenceSelection.create({
    getSelection: () => ({ epoch: referenceEpoch, parent: selectedReference && { operationId: selectedReference.id, sha256: selectedReference.sha256 },
      files: $('image-references').files, sketch: guideReference }),
    upload: async (sessionId, prepared, kind, original) => {
      if (prepared.bytes > 2 * 1024 * 1024) throw new Error('Each selected working copy must be 2 MiB or less. Choose a smaller input; your draft and references are kept.');
      if (original?.size > 50 * 1024 * 1024) throw new Error('The original reference exceeds 50 MiB. Choose a smaller original; your draft and references are kept.');
      const route = `/expert/sessions/${encodeURIComponent(sessionId)}/references`;
      const { reference } = await api(route, { kind, name: kind === 'sketch' ? 'composition-sketch.png' : 'browser-working-copy.jpg',
        dataUrl: `data:${prepared.mimeType};base64,${prepared.base64}` });
      if (reference?.sha256 !== prepared.sha256 || reference.mimeType !== prepared.mimeType || reference.byteLength !== prepared.bytes
        || reference.width !== prepared.width || reference.height !== prepared.height) throw new Error('The uploaded reference does not match the prepared image. Your draft is kept.');
      if (original) {
        const response = await fetch(`/api/images${route}/${encodeURIComponent(reference.attachmentId)}/original`, {
          method: 'POST', headers: { 'Content-Type': original.type, 'X-Attachment-Name': encodeURIComponent(original.name || 'original-image') }, body: original });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.message || 'The original reference could not be retained. Your draft and selection are kept.');
      }
      return reference;
    },
    resolve: async (sessionId, selected) => (await api(`/expert/sessions/${encodeURIComponent(sessionId)}/references/resolve`, { references: selected })).references,
    onChange: () => queueMicrotask(() => expert?.refresh())
  });
  const layoutGuide = globalThis.ImageLayoutGuide?.init({
    getContext: () => { const [width, height] = $('image-size').value.split(',').map(Number);
      return { locked: locked(), width, height, referenceCount: referenceCount(), guideAttached: !!guideReference }; },
    onReference: value => {
      if (locked() || referenceCount() - (guideReference ? 1 : 0) >= 2) throw new Error('Two references at most, including the sketch and the parent.');
      guideReference = value; ++referenceEpoch; ++draftEpoch; draftExpert = null; inputsChanged();
    },
    onRemoveReference: () => { if (locked()) return; guideReference = null; ++referenceEpoch; ++draftEpoch; draftExpert = null; inputsChanged(); }
  });
  const expert = globalThis.AgentXImageExpert?.mount({
    prepareReferences: sessionId => references.inspect(sessionId),
    matchReferences: selected => references.matches(selected),
    restoreBrief: saved => {
      if (locked() || $('image-prompt').value.trim()) return;
      globalThis.ImageBriefConstraints?.composeBrief(saved.prompt, saved.constraints);
      constraints?.setValue(saved.constraints);
      textPolicy?.setValue(saved.textPolicy, saved.constraints);
      draftExpert = null; ++draftEpoch;
      $('image-prompt').value = saved.prompt; $('image-draft-source').hidden = true;
      $('image-status').textContent = 'Saved brief recovered. Check the settings and reattach references if needed.';
      controls(); $('image-prompt').focus();
    },
    getContext: () => {
      const [width, height] = $('image-size').value.split(',').map(Number);
      return { ready: !!config?.configured, locked: locked(), prompt: $('image-prompt').value,
        profile: $('image-profile').value, width, height, referenceCount: referenceCount(),
        seed: $('image-seed').value, referenceEpoch, references: references.current(), eligibleWorkers: display.candidates(workshop, $('image-profile').value),
        constraints: constraints?.getValue({ draft: true }), constraintsInvalid: constraints ? !constraints.isValid({ forPlanning: true }) : false,
        textPolicy: textPolicy?.getValue({ draft: true }), textPolicyError: textPolicy?.getError({ forPlanning: true }) || '' };
    },
    apply: (prompt, source, policy) => {
      if (policy) textPolicy?.setValue(policy);
      draftExpert = source;
      ++draftEpoch; $('image-prompt').value = prompt; $('image-draft-source').hidden = true;
      $('image-status').textContent = 'Brief prepared with imageX · Hermes. Check the references and start the creation.';
      controls();
      $('image-prompt').focus();
    }
  });
  const starters = globalThis.AgentXImageStarters?.mount({
    getContext: () => ({ locked: locked() || !config?.configured, referenceCount: referenceCount(),
      profiles: workshop?.profiles || [], hasPrompt: !!$('image-prompt').value.trim() }),
    apply: (prompt, policy) => {
      if (policy && !textPolicy?.applyStarter(policy)) {
        $('image-starter-status').textContent = 'The text controls are unavailable. Your brief is unchanged.';
        return;
      }
      draftExpert = null;
      ++draftEpoch; $('image-prompt').value = prompt; $('image-draft-source').hidden = true;
      $('image-status').textContent = policy
        ? 'Two passes selected. Check your exact text and choose a wide format for the invitation.'
        : 'Template prepared. Replace the bracketed passages and check the references before creating.';
      controls();
      $('image-prompt').focus();
    }
  });
  function node(tag, text, className) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; }
  function facts(target, entries) {
    target.replaceChildren();
    for (const [label, value] of entries) { if (value === undefined || value === null || value === '') continue;
      const row = node('div'); row.append(node('dt', label), node('dd', String(value))); target.append(row); }
  }
  async function api(route, body) {
    const r = await fetch(`/api/images${route}`, { method: body === undefined ? 'GET' : 'POST',
      ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const result = await r.json(); if (!r.ok || !result.ok) throw Object.assign(new Error(result.message || 'Service unavailable.'), { status: r.status, code: result.code, beforeAcceptance: result.beforeAcceptance }); return result;
  }
  function controls() {
    const block = locked();
    pending.refresh();
    const tracking = pending.blocked() || pending.unavailable() || busy() || operation?.state === 'archive_failed';
    $('image-result-link').href = tracking ? '#image-progress' : '#image-result';
    $('image-link-label').textContent = tracking ? 'Status' : 'Result';
    $('image-quick').disabled = $('image-default').disabled = block;
    if (creation) {
      $('image-profile').disabled = $('image-size').disabled = $('image-references').disabled = block;
      for (const id of ['image-selected-reference', 'image-reference-previews']) {
        for (const button of $(id).querySelectorAll('button')) button.disabled = block;
      }
    }
    const prompt = $('image-prompt').value, hasBrief = !!prompt.trim();
    let valid = prompt.length <= (globalThis.ImageBriefConstraints?.MAX_PROMPT || 8000) && (!constraints || constraints.isValid({ forPlanning: true })), finalPrompt = '', renderError = '';
    try {
      if (hasBrief && (!constraints || constraints.isValid({ forPlanning: true }))) {
        const items = constraints?.getValue(), policy = textPolicy?.getValue();
        finalPrompt = globalThis.ImageTextPolicy.inspect(prompt, items, policy).prompt || '';
        globalThis.ImageTextPolicy.compose(prompt, items, policy);
      }
    }
    catch (error) { valid = false; renderError = error.message; }
    $('image-render-preview').hidden = !finalPrompt;
    $('image-render-prompt').textContent = finalPrompt;
    const problem = recipeProblem();
    $('image-create').disabled = block || pending.unavailable() || !config?.configured || !$('image-size').value || !!problem || !hasBrief || referenceCount() > 2 || !valid;
    $('image-create-help').textContent = pending.unavailable() ? 'Enable session storage to track this request safely.'
      : pending.blocked() ? 'Check the pending request below before creating another image.'
      : block ? 'Wait for the current request to finish before starting another image.'
      : !config?.configured ? 'The local render service is unavailable.'
      : !$('image-size').value ? 'Choose a recipe with an available format.'
      : problem ? problem
      : !hasBrief ? 'Describe your image in the brief to begin.'
      : referenceCount() > 2 ? 'Remove a reference: two images at most.'
      : !valid ? renderError || 'Prepare a version of at most 8,000 characters, constraints included: refine the brief or shorten it here.'
      : 'Ready to create with this brief. This button starts the local render.';
    $('image-new').disabled = block || !config; $('image-use-reference').disabled = block; $('image-reuse-brief').disabled = block;
    for (const button of $('image-gallery').querySelectorAll('button')) button.disabled = block;
    starters?.refresh();
    expert?.refresh();
    textEditor?.refresh();
    visuals?.refresh();
    imageCompare?.refresh();
    protectedComposition?.refresh();
    constraints?.refresh();
    textPolicy?.refresh();
    layoutGuide?.refresh();
  }
  function inputsChanged() {
    if (followDefaults && !locked()) renderRecipe({ notify: true });
    else updateFormMode();
  }
  function updateFormMode() {
    const count = referenceCount();
    $('image-compose-title').textContent = selectedReference ? 'Prepare an edit' : count ? 'Creation with references' : 'New creation';
    $('image-create-label').textContent = selectedReference ? 'Create the edit' : count ? 'Create the image with references' : 'Create a new image';
    const roles = [selectedReference && 'parent', ...[...$('image-references').files].map(f => f.name), guideReference && 'sketch'].filter(Boolean);
    $('image-reference-help').textContent = count > 2 ? 'Remove a reference. Two images fit, including the parent and sketch.'
      : count ? `${count} reference${count > 1 ? 's' : ''} attached. ` + roles.map((role, i) => `Image ${i + 1} · ${role}`).join(' / ') + '. Describe what changes and what must stay. Check for unintended changes.'
      : 'Without an attached reference, the model creates a new composition.';
    const value = $('image-size').value, [w, h] = value.split(',').map(Number), p = currentRecipe();
    const framed = count && p?.editingFraming === 'first-reference';
    $('image-format-help').textContent = !value ? 'No available format for this recipe.'
      : framed ? `Image 1 sets the framing. Target area ${mp(w * h)}. Check the actual dimensions on the result.`
      : `Requested format · ${dimensions(w, h)}`;
    const format = !value ? 'Choose a format' : framed ? `Image 1 · ${mp(w * h)}` : `${w}×${h}`;
    $('image-journey-format').textContent = `${format} · ${count}/2 refs`;
    $('image-review-selection').textContent = `${p?.label || 'Choose a recipe'} · ${format} · ${count}/2 references`;
    controls();
  }
  function renderRecipe({ notify = false, reset = false } = {}) {
    const menu = $('image-size');
    const automatic = followDefaults && !!creation;
    const previous = reset ? (automatic ? genericSizes[0].width + ',' + genericSizes[0].height : '') : menu.value;
    const aspect = [...menu.options].find(option => option.value === previous)?.dataset.ratio;
    const selected = currentRecipe(); if (!selected) return;
    const sizes = automatic
      ? display.defaultFormats(recipe(config.defaultProfile), creation, genericSizes, workshop?.dimensions, referenceCount())
      : display.formats(selected, genericSizes, workshop?.dimensions);
    const choice = display.choose(sizes, previous, aspect);
    if (automatic) $('image-profile').value = choice?.profile || config.defaultProfile;
    const p = currentRecipe(); if (!p) return;
    const quick = config.conversationProfile?.id;
    const license = config.profiles.find(item => item.id === p.id)?.license;
    const identity = p.declaredIdentity;
    const precision = p.loaderType ? `Loader · ${p.loaderType}` : p.precision;
    $('image-recipe-meta').textContent = [p.id === config.defaultProfile && (creation ? 'General default' : 'Default'),
      p.id === creation?.id && 'Creation default', p.creationOnly && 'Text only', p.id === quick && 'Quick sketch',
      p.steps && `${p.steps} steps`, precision, license].filter(Boolean).join(' · ');
    $('image-host').textContent = display.candidates(workshop, p.id);
    const workers = display.eligible(workshop, p.id);
    $('image-gpu').textContent = [...workers.map(display.hardware),
      'Configuration only. Core checks availability and assigns one worker when accepting the request. Other services may need to release GPU memory.'].join(' — ');
    $('image-recipe-summary').replaceChildren();
    const heading = node('div', undefined, 'recipe-top');
    heading.append(node('strong', p.label), node('span', p.steps ? `${p.steps} steps` : 'Steps unavailable', 'recipe-pill'));
    $('image-recipe-summary').append(heading, node('p', p.description || 'Check the result against your brief.'));
    facts($('image-components'), [['Declared recipe', identity && `${identity.id} · ${identity.version}`],
      ['Maximum area', mp(p.maxPixels)], ['Diffusion', p.diffusion], ['File label', p.fileType], ['Loader', p.loaderType],
      ['Encoder', p.encoder], ['Caption encoder', p.captioner], ['VAE', p.vae], ['Licence', license]]);
    menu.replaceChildren(...sizes.map(({ value, ratio, width, height, profile }) => {
      const change = profile === p.id ? '' : ' · ' + recipe(profile).label;
      const option = node('option', `${ratio} · ${width} × ${height} · ${mp(width * height)}${change}`);
      option.value = value; option.dataset.ratio = ratio; return option;
    }));
    menu.value = choice?.value || '';
    const warning = $('image-format-change');
    warning.hidden = !notify || !previous || !choice || previous === choice.value;
    if (!warning.hidden) warning.textContent = `Format adjusted from ${previous.replace(',', ' × ')} to ${dimensions(choice.width, choice.height)}. ${choice.ratio === aspect ? 'Aspect preset retained.' : 'Check the new aspect ratio before creating.'}`;
    updateFormMode();
  }
  function renderReceipt() {
    const rows = display.receipt(operation, history);
    const available = Object.values(operation.timings?.phasesMs || {}).some(value => display.duration(value) !== null);
    const recorded = operation.resources?.status === 'recorded';
    $('image-receipt').hidden = ACTIVE.includes(operation.state);
    facts($('image-receipt-facts'), rows);
    $('image-receipt-note').textContent = [
      available ? 'Execution includes preparation through restoration. Time before execution is separate.' : 'Separate phase times unavailable.',
      recorded ? 'Worker times overlap Core phases. Process memory includes all jobs in that process.' : 'Worker measurements unavailable.'
    ].join(' ');
  }
  function renderResultFacts() {
    textEditor?.refresh();
    visuals?.refresh();
    imageCompare?.refresh();
    protectedComposition?.refresh();
    if (!operation) return;
    const d = shownDetails, a = operation.artifact;
    renderReceipt();
    facts($('image-result-facts'), [['Model / recipe', d?.recipe.label || operation.label || operation.profile],
      ['Actual dimensions', a ? dimensions(a.width, a.height) : null], ['Steps', d?.recipe.steps],
      ['Assigned worker', operation.worker || d?.worker?.id || d?.worker?.label], ['Currently associated GPU', d?.worker?.gpu],
      ['Execution total', display.duration(operation.timings?.totalMs)]]);
    $('image-result-facts').hidden = !a || operation.state !== 'completed' || !operation.runtimeRestored;
    if (!d) return;
    $('image-saved-prompt').textContent = d.request.prompt || 'Brief not available.';
    facts($('image-saved-recipe'), [['Requested format', d.request.width && d.request.height ? dimensions(d.request.width, d.request.height) : null],
      ['Recorded recipe', d.recipe.declaredIdentity?.id], ['Recorded version', d.recipe.declaredIdentity?.version],
      ['Prepared graph (SHA-256)', d.execution?.graphSha256],
      ['Seed', d.request.seed], ['Diffusion', d.recipe.diffusion], ['Encoder', d.recipe.encoder], ['Caption encoder', d.recipe.captioner], ['VAE', d.recipe.vae],
      ['Precision', d.recipe.precision], ['Archive', d.archivePath]]);
    const parent = d.lineage?.parent;
    if (parent) {
      const row = node('div'), value = node('dd'), link = node('a', 'View the chosen original'), preview = node('img');
      link.href = `/images?operation=${encodeURIComponent(parent.operationId)}`;
      preview.src = `/api/images/operations/${encodeURIComponent(parent.operationId)}/image`;
      preview.alt = 'Parent original of this edit'; preview.loading = 'lazy'; preview.width = 96;
      value.append(link, preview, node('span', dimensions(parent.width, parent.height)));
      row.append(node('dt', 'Recorded parent image'), value); $('image-saved-recipe').append(row);
    }
    $('image-result-details').hidden = false;
    if (d.expert) {
      const row = node('div'), value = node('dd'), link = node('a', 'Brief prepared with imageX · Hermes');
      link.href = `/images?expertSession=${encodeURIComponent(d.expert.sessionId)}#imagex`;
      value.append(link, node('span', d.expert.promptEdited ? ' · prompt adjusted after the proposal' : ' · prompt proposed by Hermes'));
      row.append(node('dt', 'Collaboration'), value); $('image-saved-recipe').append(row);
    }
    $('image-result-note').textContent = 'The worker was recorded at acceptance. GPU details come from its current configuration.';
    $('image-result-note').hidden = false;
  }
  async function loadDetails(op) {
    const cached = detailsCache.get(op.id);
    if (cached?.stamp === op.updatedAt) return cached.data;
    const result = await api(`/operations/${encodeURIComponent(op.id)}/details`);
    detailsCache.set(op.id, { stamp: op.updatedAt, data: result.details }); return result.details;
  }
  function resetExport(ready) {
    ++exportEpoch;
    $('image-export').hidden = !ready; $('image-export').open = false;
    $('image-export-prepare').disabled = false;
    $('image-export-status').textContent = ''; $('image-export-links').replaceChildren();
  }
  async function prepareExport() {
    const op = operation, epoch = ++exportEpoch;
    if (op?.state !== 'completed' || !op.runtimeRestored) return;
    $('image-export-prepare').disabled = true; $('image-export-links').replaceChildren();
    $('image-export-status').textContent = 'Checking the archived files…';
    try {
      const url = `/api/images/operations/${encodeURIComponent(op.id)}/export`;
      const response = await fetch(url, { method: 'GET' }), manifest = await response.json();
      if (!response.ok) throw new Error(manifest.message || 'This export is unavailable.');
      if (epoch !== exportEpoch || operation?.id !== op.id) return;
      const list = node('ul'), add = (label, href, filename) => {
        const row = node('li'), link = node('a', label); link.href = href; link.download = filename; row.append(link); list.append(row);
      };
      add('Recipe manifest', url, 'image-recipe.json');
      for (const part of manifest.parts) {
        if (!/^(graph\.json|output\.(png|jpg)|reference-[01]-(source\.(png|jpg)|worker\.png))$/.test(part.name)) throw new Error('Invalid file list.');
        add(part.name, `${url}/parts/${encodeURIComponent(part.name)}`, part.name);
      }
      $('image-export-links').replaceChildren(list);
      $('image-export-status').textContent = 'Files verified. Download the manifest and the parts you want to keep.';
    } catch (error) { if (epoch === exportEpoch) $('image-export-status').textContent = error.message; }
    finally { if (epoch === exportEpoch) $('image-export-prepare').disabled = false; }
  }
  function show(op, source = origin) {
    operation = op; origin = source;
    const busy = ACTIVE.includes(op.state), ready = op.state === 'completed' && op.runtimeRestored === true && op.artifact;
    // A plain visit can find an earlier operation in progress. Show its
    // recorded recipe while locked, then restore the new brief defaults.
    if (starting && source === 'generation' && busy && creation && recipe(op.profile)) {
      viewingQueuedRecipe = true;
      followDefaults = false;
      $('image-profile').value = op.profile;
      renderRecipe();
    } else if (viewingQueuedRecipe && !busy && op.state !== 'unknown') {
      viewingQueuedRecipe = false;
      followDefaults = true;
      renderRecipe({ reset: true });
    }
    resetExport(ready);
    $('image-receipt').open = false;
    $('image-result-title').textContent = busy ? 'Your image is taking shape' : source === 'library' ? 'Library image' : 'Request result';
    $('image-result-origin').textContent = source === 'library' ? 'LIBRARY' : source === 'continuation' ? 'FROM THE CONVERSATION' : 'THIS REQUEST';
    $('image-result-origin').hidden = false;
    $('image-preview-help').textContent = source === 'library' ? 'Viewing a kept image. Your brief and references stay unchanged.' : 'The result is available after archiving and returning resources.';
    $('image-recheck').hidden = true;
    $('image-operation-link').hidden = !!ready;
    $('image-operation-link').href = `/images?operation=${encodeURIComponent(op.id)}#image-progress`;
    $('image-operation-link').textContent = `Operation · ${op.id}`;
    const status = op.state === 'completed' && !ready ? 'Waiting for archive and restoration confirmation.' : statuses[op.state] || op.state;
    $('image-status').textContent = source === 'library' ? 'Library preview selected. Your current brief is unchanged.'
      : [status, op.worker && `Assigned worker · ${op.worker}`, op.error, busy && op.cancelRequested && 'Cancellation requested…'].filter(Boolean).join(' ');
    // Archiving and restoring always finish; once asked, cancelling again does nothing.
    $('image-cancel').hidden = !busy || ['archiving', 'restoring'].includes(op.state); $('image-cancel').disabled = Boolean(op.cancelRequested);
    $('image-recover').hidden = !['unknown', 'archive_failed'].includes(op.state);
    $('image-stages').hidden = !busy;
    const stage = { queued: 0, accepted: 1, reserving: 1, generating: 2, archiving: 3, restoring: 4 }[op.state];
    [...$('image-stages').children].forEach((el, i) => { el.className = i === stage ? 'current' : i < stage ? 'done' : ''; if (i === stage) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current'); });
    $('image-use-reference').hidden = !ready; $('image-reuse-brief').hidden = !ready;
    $('image-improve-help').hidden = !ready;
    $('image-text-open').hidden = !!ready;
    $('image-output').hidden = !ready; $('image-download').hidden = !ready; $('image-placeholder').hidden = Boolean(ready);
    if (ready) { $('image-output').src = op.artifact.url; $('image-download').href = op.artifact.url; }
    shownDetails = null; $('image-result-details').hidden = true; $('image-result-note').hidden = true; renderResultFacts(); controls();
    for (const button of $('image-gallery').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.operation === op.id));
    clearTimeout(pollTimer);
    if (busy) pollTimer = setTimeout(poll, 1500);
    else { void loadHistory(); if (ready) void loadDetails(op).then(d => { if (operation?.id !== op.id) return; shownDetails = d; renderResultFacts(); }).catch(() => {
      if (operation?.id !== op.id) return; $('image-result-note').textContent = 'The recorded recipe cannot be loaded right now.'; $('image-result-note').hidden = false;
    }); }
  }
  async function applyDraft(op) {
    const epoch = ++draftEpoch;
    try {
      const { draft } = await api(`/operations/${encodeURIComponent(op.id)}/draft`);
      if (epoch !== draftEpoch || operation?.id !== op.id) return;
      if (!config.profiles.some(p => p.id === draft.profile)) throw new Error('This older recipe is no longer available. Its brief remains viewable under the image.');
      constraints?.setValue(draft.constraints);
      textPolicy?.setValue(draft.textPolicy, draft.constraints);
      draftExpert = op.expert ? { sessionId: op.expert.sessionId, turnId: op.expert.turnId } : null;
      followDefaults = false;
      $('image-prompt').value = draft.visualPrompt ?? draft.prompt; $('image-seed').value = draft.seed ?? ''; $('image-profile').value = draft.profile; renderRecipe();
      const size = `${draft.width},${draft.height}`, p = currentRecipe();
      if (![...$('image-size').options].some(o => o.value === size) && display.fits(p, draft.width, draft.height, workshop?.dimensions)) {
        const option = node('option', `Previous format · ${dimensions(draft.width, draft.height)}`); option.value = size; option.dataset.ratio = display.ratio(draft.width, draft.height); $('image-size').append(option);
      }
      if ([...$('image-size').options].some(o => o.value === size && !o.disabled)) $('image-size').value = size;
      if ($('image-size').value !== size) {
        $('image-format-change').textContent = 'The recorded format is unavailable. Review the new dimensions before creating.';
        $('image-format-change').hidden = false;
      }
      $('image-draft-source').textContent = `Brief and settings reused from the creation of ${new Date(op.createdAt).toLocaleDateString('en-US')}. The viewed image becomes a reference only with the "Attach this image" button. References already attached stay in place.`;
      $('image-draft-source').hidden = false; updateFormMode();
    } catch (error) { if (epoch === draftEpoch) $('image-status').textContent = error.message; }
  }
  async function select(op) {
    if (locked()) return;
    ++draftEpoch; show(op, 'library');
  }
  async function poll() {
    const id = operation?.id; if (!id) return;
    try { const result = await api(`/operations/${encodeURIComponent(id)}`); if (operation?.id === id) show(result.operation); }
    catch (error) {
      if (operation?.id !== id) return;
      // Losing read access cannot establish that an accepted job stopped.
      if (error.status >= 400 && error.status < 500) {
        $('image-status').textContent = 'Progress unavailable. Check this same operation before starting another image.';
        $('image-recheck').hidden = false;
        return;
      }
      $('image-status').textContent = 'Connection interrupted. Checking the recorded request…'; pollTimer = setTimeout(poll, 5000);
    }
  }
  function renderHistory() {
    const query = $('image-search').value.trim().toLocaleLowerCase('fr-CA');
    const visible = history.filter(op => [op.label, op.profile, op.artifact.width, op.artifact.height, new Date(op.createdAt).toLocaleDateString('en-US')].join(' ').toLocaleLowerCase('fr-CA').includes(query));
    $('image-gallery').replaceChildren();
    $('image-gallery-count').textContent = `${visible.length} image${visible.length > 1 ? 's' : ''} shown · the last 30 operations are checked.`;
    for (const op of visible) {
      const button = node('button'), img = node('img'), caption = node('div', undefined, 'gallery-caption');
      button.type = 'button'; button.dataset.operation = op.id; button.setAttribute('aria-pressed', String(operation?.id === op.id));
      button.setAttribute('aria-label', `View ${op.label || op.profile}, ${op.artifact.width} by ${op.artifact.height} pixels, ${new Date(op.createdAt).toLocaleDateString('en-US')}`);
      img.src = op.artifact.url; img.alt = 'Kept creation'; img.loading = 'lazy';
      caption.append(node('strong', op.label || op.profile), node('span', dimensions(op.artifact.width, op.artifact.height)),
        node('span', `${new Date(op.createdAt).toLocaleDateString('en-US')} · ${op.runtimeRestored && op.state === 'completed' ? 'Ready' : statuses[op.state] || op.state}`), node('span', 'Open preview ↗', 'gallery-open'));
      button.append(img, caption); button.addEventListener('click', () => { void select(op); }); $('image-gallery').append(button);
    }
    if (!visible.length) $('image-gallery').append(node('p', query ? 'No creation matches this filter.' : 'Your archived creations will appear here.', 'gallery-empty'));
    controls();
  }
  async function loadHistory() {
    try { const result = await api('/operations'); history = result.operations.filter(x => x.artifact && x.state === 'completed' && x.runtimeRestored); renderHistory(); if (operation) renderReceipt(); return result.operations; }
    catch { $('image-gallery-count').textContent = 'The library cannot be loaded right now.'; return []; }
  }
  $('image-form').addEventListener('input', () => { ++draftEpoch; controls(); });
  $('image-search').addEventListener('input', renderHistory);
  $('image-recheck').addEventListener('click', () => {
    if (!ACTIVE.includes(operation?.state)) return;
    $('image-recheck').hidden = true; clearTimeout(pollTimer); void poll();
  });
  $('image-size').addEventListener('change', () => { $('image-format-change').hidden = true; inputsChanged(); });
  $('image-profile').addEventListener('change', () => { followDefaults = false; renderRecipe({ notify: true }); });
  function setRecipe(id, automatic = false) {
    if (locked() || !config?.profiles.some(p => p.id === id)) return;
    followDefaults = automatic && !!creation;
    ++draftEpoch; $('image-profile').value = id; renderRecipe({ notify: true });
  }
  $('image-quick').addEventListener('click', () => setRecipe(config?.conversationProfile?.id));
  $('image-default').addEventListener('click', () => setRecipe(config?.defaultProfile, true));
  $('image-reuse-brief').addEventListener('click', () => { if (!locked() && operation) void applyDraft(operation); });
  $('image-export-prepare').addEventListener('click', () => { void prepareExport(); });
  $('image-new').addEventListener('click', () => {
    if (locked()) return;
    ++draftEpoch; ++referenceEpoch; selectedReference = null; guideReference = null; operation = null; shownDetails = null;
    draftExpert = null;
    resetExport(false);
    // The inline proposal remains an independent draft when the creation form resets.
    const proposed = $('imagex-proposal-prompt').value;
    $('image-form').reset(); $('image-profile').value = config.defaultProfile; followDefaults = !!creation;
    $('imagex-proposal-prompt').value = proposed; $('imagex-proposal-panel').hidden = true;
    constraints?.reset();
    textPolicy?.reset();
    for (const id of ['image-draft-source', 'image-selected-reference', 'image-result-origin', 'image-output', 'image-download', 'image-use-reference', 'image-reuse-brief', 'image-result-details', 'image-result-facts', 'image-receipt', 'image-result-note', 'image-operation-link', 'image-recheck', 'image-cancel', 'image-recover', 'image-stages', 'image-improve-help']) $(id).hidden = true;
    $('image-text-open').hidden = false;
    $('image-reference-previews').replaceChildren(); $('image-placeholder').hidden = false;
    $('image-result-title').textContent = 'Your next result'; $('image-preview-help').textContent = 'An image selected in the library is shown here.';
    $('image-status').textContent = 'New brief. Choose a recipe and a format.'; renderRecipe({ reset: true }); renderHistory(); $('image-prompt').focus();
  });
  $('image-references').addEventListener('change', () => {
    ++referenceEpoch; draftExpert = null; $('image-reference-previews').replaceChildren();
    const files = [...$('image-references').files];
    files.slice(0, 2).forEach((file, i) => { const item = node('div', undefined, 'reference-preview'), img = node('img');
      const url = URL.createObjectURL(file); img.src = url; img.alt = file.name; img.onload = img.onerror = () => URL.revokeObjectURL(url);
      item.append(img, node('span', `Image ${i + (selectedReference ? 2 : 1)} · ${file.name}`)); $('image-reference-previews').append(item);
    });
    if (files.length) { const remove = node('button', 'Remove attached files', 'quiet-button'); remove.type = 'button'; remove.addEventListener('click', () => { $('image-references').value = ''; $('image-references').dispatchEvent(new Event('change')); }); $('image-reference-previews').append(remove); }
    inputsChanged();
  });
  $('image-text-open').addEventListener('click', () => { textEditor?.open(); });
  $('image-use-reference').addEventListener('click', () => {
    if (locked() || !operation) return;
    const selected = operation; ++referenceEpoch;
    try {
      if ($('image-references').files.length + (guideReference ? 1 : 0) >= 2) throw new Error('Remove a reference to add this creation to the references.');
      if (selected.state !== 'completed' || selected.runtimeRestored !== true || !selected.artifact?.sha256) throw new Error('The chosen original must be archived and its resources returned.');
      selectedReference = { id: selected.id, sha256: selected.artifact.sha256 };
      $('image-selected-reference').replaceChildren(); const thumb = node('img'), copy = node('div'), remove = node('button', 'Remove', 'quiet-button');
      thumb.src = selected.artifact.url; thumb.alt = 'Image 1 attached as a reference'; copy.append(node('strong', 'Image 1 · chosen original'), node('p', 'The archived parent stays unchanged. Its original recipe sets the size limit. Core verifies the file before rendering.'));
      remove.type = 'button'; remove.addEventListener('click', () => { ++referenceEpoch; selectedReference = null; $('image-selected-reference').hidden = true; $('image-references').dispatchEvent(new Event('change')); });
      $('image-selected-reference').append(thumb, copy, remove); $('image-selected-reference').hidden = false;
      $('image-references').dispatchEvent(new Event('change')); $('image-prompt').focus();
    } catch (error) { $('image-status').textContent = error.message; }
  });
  // Enter in a one-line field (sketch zone, seed, constraint) must not submit: submitting starts a GPU render.
  $('image-form').addEventListener('keydown', event => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault(); });
  $('image-form').addEventListener('submit', async event => {
    event.preventDefault(); if (locked() || !config?.configured || !$('image-size').value) return;
    if (recipeProblem()) return controls();
    pendingSubmit = true; controls(); ++draftEpoch;
    try {
      const files = [...$('image-references').files], ref = selectedReference;
      if (files.length + (ref ? 1 : 0) + (guideReference ? 1 : 0) > 2) throw new Error('Two references at most, including the chosen creation and the sketch.');
      const [width, height] = $('image-size').value.split(',').map(Number);
      const payload = { prompt: $('image-prompt').value, profile: $('image-profile').value, width, height,
        ...(constraints?.getValue() && { constraints: constraints.getValue() }),
        ...(textPolicy?.getValue() && { textPolicy: textPolicy.getValue() }),
        ...(draftExpert && { expert: draftExpert }),
        ...($('image-seed').value !== '' && { seed: Number($('image-seed').value) }) };
      if (payload.prompt.length > (globalThis.ImageBriefConstraints?.MAX_BRIEF || 32000)) throw new Error('The brief exceeds 32,000 characters. Shorten it before continuing; all pasted text is kept.');
      if (payload.prompt.length > (globalThis.ImageBriefConstraints?.MAX_PROMPT || 8000)) throw new Error('The entered brief exceeds 8,000 characters. Use "Refine my brief" with Hermes, or shorten the text.');
      globalThis.ImageTextPolicy.compose(payload.prompt, payload.constraints, payload.textPolicy);
      const declared = workshop?.profiles.find(p => p.id === payload.profile)?.declaredIdentity;
      if (declared) { payload.recipeId = declared.id; payload.recipeVersion = declared.version; }
      if (ref) payload.parent = { operationId: ref.id, sha256: ref.sha256 };
      const prepared = await references.render();
      payload.references = prepared.references;
      if (prepared.referenceSelection) payload.referenceSelection = prepared.referenceSelection;
      await pending.submit({ ...payload, actionKey: crypto.randomUUID() });
    } catch (error) { $('image-status').textContent = error.message; }
    finally { pendingSubmit = false; controls(); }
  });
  $('image-cancel').addEventListener('click', async () => { try { show((await api(`/operations/${operation.id}/cancel`, {})).operation); } catch (error) { $('image-status').textContent = error.message; } });
  $('image-recover').addEventListener('click', async () => {
    $('image-recover').disabled = true;
    try { show((await api(`/operations/${operation.id}/${operation.state === 'archive_failed' ? 'archive' : 'recover'}`, {})).operation); }
    catch (error) { $('image-status').textContent = error.message; } finally { $('image-recover').disabled = false; }
  });
  (async () => {
    try {
      config = await api('/status');
      try { workshop = await api('/workshop'); } catch { workshop = { profiles: [], worker: null }; }
      const creationId = config.creationProfile ?? workshop.creationProfile;
      if (creationId && config.profiles.some(p => p.id === creationId) && recipe(creationId)?.creationOnly) creation = recipe(creationId);
      for (const p of config.profiles) {
        const option = node('option', p.label + (recipe(p.id).creationOnly ? ' · Text only' : ''));
        option.value = p.id; $('image-profile').append(option);
      }
      $('image-profile').value = config.defaultProfile;
      const quick = config.profiles.find(p => p.id === config.conversationProfile?.id);
      $('image-quick').hidden = !quick;
      $('image-default').hidden = !creation && (!quick || quick.id === config.defaultProfile);
      // An interrupted submission must see the same default recipe and size
      // before the tab checks its original request or opens a saved draft.
      followDefaults = !!creation;
      if (config.profiles.length) renderRecipe({ reset: followDefaults });
      controls();
      $('image-status').textContent = config.configured ? 'Ready. One request at a time. Use the library to view your creations.' : 'The local image service is not configured.';
      const ops = await loadHistory(), requestedId = new URLSearchParams(location.search).get('operation');
      if (await pending.resume()) return;
      if (requestedId) { const op = (await api(`/operations/${encodeURIComponent(requestedId)}`)).operation; show(op, 'continuation'); await applyDraft(op); }
      else {
        const current = ops.find(x => ACTIVE.includes(x.state) || x.state === 'unknown') || ops.find(x => x.state === 'archive_failed');
        if (current) show(current, 'generation');
      }
    } catch (error) { $('image-status').textContent = error.message; }
    finally { starting = false; controls(); }
  })();
})();
