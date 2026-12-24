'use strict';

// What a turn's tool receipts allow Core to present (extracted from persona-turn).
// A sound or a plant card is shown only from a receipt of this very turn: the
// native run id, or the Core turn id on the local engine. Nothing the model
// writes in its answer can select one.

const { plantBlock } = require('./family-plant-tool');

const nativeReceipt = (evidence, tools) => evidence?.status === 'observed' && evidence.runId
  ? evidence.receipts?.filter(row => tools.includes(row.tool) && row.runId === evidence.runId).at(-1) || null : null;

/**
 * The sound a receipt allows, null to clear a preselected one, or undefined to
 * keep it: a native personal turn decides from its verified get_sound receipt;
 * a local turn from Core's own completed receipt.
 */
function receiptSound({ pack, clipPlayer, preselected, evidence, sounds, soundTurnId }) {
  if (!clipPlayer || preselected) return undefined;
  if (evidence?.authority === 'agentx/core') {
    if (!(pack.childSafe || pack.id === 'personal_operator') || !soundTurnId || evidence.status !== 'observed') return undefined;
    const receipt = evidence.receipts?.find(row => row.tool === 'get_sound' && row.turnId === soundTurnId && row.status === 'completed'
      && row.playbackRequested === true && row.availability === 'available' && row.soundId);
    return receipt ? sounds.get(receipt.soundId) : undefined;
  }
  if (!pack.childSafe) {
    const receipt = nativeReceipt(evidence, ['agentx__get_sound', 'get_sound']);
    return receipt?.status === 'verified' ? sounds.get(receipt.soundId) : null;
  }
  return undefined;
}

/**
 * The plant card a native Famille turn's verified get_plant receipt allows
 * (#1707), re-read from the published card; null otherwise. The local engine
 * shows its card through family_plant_show instead.
 */
async function receiptPlant({ pack, backend, evidence, plants, language }) {
  if (!pack.childSafe || backend !== 'openclaw' || !plants) return null;
  const receipt = nativeReceipt(evidence, ['agentx__get_plant', 'get_plant']);
  if (receipt?.status !== 'verified' || !/^[a-f0-9]{24}$/.test(receipt.plantId || '')) return null;
  try {
    const { plant } = await plants.get({ id: receipt.plantId, view: 'child' });
    return plantBlock(plant, language);
  } catch { return null; }
}

module.exports = { receiptPlant, receiptSound };
