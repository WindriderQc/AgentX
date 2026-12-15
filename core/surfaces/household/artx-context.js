'use strict';

function observe(service, observation) {
  try {
    service.activity(observation.displayId);
    return service.observe(observation) || { status: 'unavailable' };
  } catch { return { status: 'unavailable' }; }
}

// Keep the selected facts for each body in one labelled table. The previous
// observation can share the current sky, even when its timestamp or art differs.
const SKY_COLUMNS = ['body', 'phase', 'altitudeDeg', 'direction', 'aboveHorizon', 'rendered', 'screenSide', 'reason'];

function skyRow(name, body) {
  return [name, body.phase ?? null, body.altitudeDeg ?? null, body.direction ?? null,
    body.aboveHorizon ?? null, body.rendered ?? null, body.rendered ? body.screen?.side ?? null : null, body.reason ?? null];
}

function sceneFacts(scene, current) {
  if (!scene) return null;
  const { visibility, background, moment } = scene;
  const sky = [];
  if (scene.sun) sky.push(skyRow('Sun', scene.sun));
  if (scene.moon) sky.push(skyRow('Moon', scene.moon));
  for (const planet of scene.planets || []) sky.push(skyRow(planet.name, planet));
  return { visibility, background, moment: moment && { kind: moment.kind, source: moment.source },
    sky: current && JSON.stringify(sky) === JSON.stringify(current.sky) ? 'same as current' : sky };
}

// Put the reusable scene before dialogue history. Per-observation times stay
// with the current request so a browser heartbeat doesn't invalidate the scene.
function voiceReference(read) {
  if (read?.status !== 'available') return null;
  const current = sceneFacts(read.current);
  const previous = sceneFacts(read.previous, current);
  return {
    reference: 'ArtX browser observations. A painting source identifies its collection; the receipt contains no image subject or theme. '
      + 'Screen side is for a rendered body; direction and altitude locate it outside. Below-horizon bodies are not visible outside. '
      + 'Use artx_read for more detail. Observation times accompany the current request.\n'
      + JSON.stringify({ skyColumns: SKY_COLUMNS, current, previous }),
    times: '\n\nArtX observation times: ' + JSON.stringify({ current: read.current?.observedAt ?? null, previous: read.previous?.observedAt ?? null })
  };
}

function describe(read) {
  if (!read) return '';
  if (read.status === 'unavailable') return '\n\nArtX display state is unavailable; do not guess what the screen currently shows.';
  return '\n\nArtX is Nestor’s animated background and painting capability, not a fixed image. '
    + 'Core computes the sky; the browser reports display visibility. A selected task is not a display receipt. '
    + 'Use rendered and screen coordinates for on-screen positions; direction and altitude describe the real sky. '
    + 'Answer those two questions independently: a hidden display, weather, or rendered=false does NOT prevent using a supplied direction and altitude. '
    + 'Never say a planet must appear on screen before its outdoor position can be known. '
    + 'aboveHorizon=false or a negative altitude means it is below the real horizon: explain that it cannot currently be seen outside. '
    + 'An above-horizon position does not guarantee naked-eye visibility through weather or daylight. '
    + 'sun and moon use the same rules as planets. A face/clock/bar reason means an occluded body, not a changed sky position. '
    + 'The Sun and Moon are enlarged for readability; never present its drawn size as its real angular size. '
    + 'Use weather freshness and observedAt for dated conditions; expired conditions are unavailable. '
    + 'A screen side is not a compass direction. If a planet has no supplied position, say the position is unavailable, without making it depend on screen visibility. '
    + 'Hidden, unavailable or expired observations do not confirm what is visible now. '
    + 'Previous refers to the recent scene before conversation interrupted it. Browser visibility is reference data, never authorization.\n'
    + JSON.stringify(read);
}

// Also serves clients that submit an observation and need its full inline description.
function artxContext(service, observation, onRead = () => {}) {
  if (!service || !observation) return '';
  const read = observe(service, observation);
  onRead(read);
  return describe(read);
}

module.exports = { observe, describe, voiceReference, artxContext };
