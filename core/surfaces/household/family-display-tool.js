'use strict';

// Turn-bound view selection. It is not an MCP or owner tool, and it cannot
// accept URLs, physical actions, or a target supplied by conversation history.
const NAME = 'family_open_view';
const HANDOFF = 'forge-3d';
const IDs = ['math-lab', 'earth', 'ecosystem'];
const description = 'Open an available digital view when requested by the current speaker. Use the meaning of the request, including ordinary Quebec French. Do not call for negation, quotation, discussion about a view, or an unrelated action. For an invitation to use the interactive math workshop or to do math in 3D, use Math Lab, not image generation; a standalone arithmetic question needs no workshop. Forge opens the separate editor; this does not create or transfer a project. If the request includes creating a project, tell the speaker to repeat that part inside Forge. Answer any other parts normally.';

const stationSelection = 'Select the international space station 3D view when the speaker wants to see or explore it. This opens the configured scene. A question about pass times, a mention, or a request to keep the screen unchanged does not request this view. No observer location or pass lookup is needed to display it.';

function bind({ catalog, browser, signal, personal = false }) {
  const ids = personal ? ['iss'] : IDs;
  const views = new Map(ids.flatMap(id => {
    const target = catalog.parse(id);
    return target && catalog.mode(target) === 'frame'
      ? [[id, { id, target: catalog.canonical(target), title: catalog.label(target) }]] : [];
  }));
  if (browser && !personal) views.set(HANDOFF, { id: HANDOFF, title: 'Forge 3D' });
  if (!views.size) return null;
  const definition = { type: 'function', function: { name: NAME,
    description: personal ? stationSelection : description + ' Available: ' + [...views.values()].map(view => view.id + ' = ' + view.title).join('; '),
    parameters: { type: 'object', additionalProperties: false, required: ['view'],
      properties: { view: { type: 'string', enum: [...views.keys()] } } } } };
  let selected;
  return {
    definition,
    get selected() { return signal.aborted ? null : selected; },
    execute(args) {
      if (signal.aborted) return { error: 'TURN_CANCELLED' };
      if (selected) return { error: 'VIEW_ALREADY_SELECTED' };
      const view = args && Object.keys(args).length === 1 ? views.get(args.view) : null;
      if (!view) return { error: 'VIEW_UNAVAILABLE' };
      selected = view;
      return { view: view.id, status: 'selected', browserApplied: false,
        message: 'Core selected the view. Do not claim it has loaded or that any project was created.' };
    },
  };
}

module.exports = { NAME, HANDOFF, bind };
