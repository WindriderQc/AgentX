'use strict';

// Only coarse, trusted activity types cross into the family conversation.
// Neither the operator's job title nor a shared queue entry is evidence here.
const descriptions = Object.freeze({
  inference_active: ['Big Brain traite une autre demande.', 'Big Brain is handling another request.'],
  workload_reserved: ['Big Brain est réservé pour un autre travail.', 'Big Brain is reserved for another job.'],
  benchmark_reserved: ['Big Brain est réservé pour un test de modèle.', 'Big Brain is reserved for a model test.'],
  image_reserved: ['Big Brain est réservé pour la création d’une image.', 'Big Brain is reserved for image generation.'],
  maintenance_active: ['Big Brain est en maintenance.', 'Big Brain is undergoing maintenance.'],
  host_down: ['Je n’arrive pas à joindre Big Brain.', 'I can’t reach Big Brain.'],
  unknown: ['Je ne peux pas confirmer ce que fait Big Brain.', 'I can’t confirm what Big Brain is doing.']
});
const categoryOf = value => typeof value === 'string' && Object.hasOwn(descriptions, value) ? value : 'unknown';
function categoryFor({ occupied, cause, holder, reason }) {
  const yielded = cause === 'admission_conflict_unclassified' && holder?.yielded === true;
  if (holder?.type === 'workload' && (yielded || (occupied && cause === 'workload_reserved'))) {
    if (holder.principal === 'benchmark-service' && ['benchmark', 'profiler'].includes(holder.kind)) return 'benchmark_reserved';
    if (holder.principal === 'core-local-images' && holder.kind === 'images') return 'image_reserved';
    return 'workload_reserved';
  }
  if (occupied && holder?.type === 'inference' && ['inference_active', 'inference_residency_active'].includes(cause)) return 'inference_active';
  if (occupied && holder?.type === 'maintenance' && cause === 'maintenance_active') return cause;
  return reason === 'host_down' ? 'host_down' : 'unknown';
}
function description(value, language = 'fr') {
  return descriptions[categoryOf(value)][language === 'en' ? 1 : 0];
}

// The optional local recordings and the spoken status share this exact text.
const maintenanceMessages = Object.freeze({
  fr: 'Maintenance en cours, réessaie dans un instant.',
  en: 'Please try again shortly while maintenance is in progress.'
});

// Speak the reason only if there is a real consequence for the user.
function limitation(reason, category, language = 'fr') {
  const en = language === 'en';
  if (reason === 'backup_context_unavailable') return en
    ? 'Can you split your request into shorter parts?' : 'Peux-tu diviser ta demande en questions plus courtes ?';
  const known = categoryOf(category) !== 'unknown';
  if (reason === 'family_primary_required') {
    const outcome = en ? 'I couldn’t start your drawing.' : 'Je n’ai pas pu lancer ton dessin.';
    return known ? description(category, language) + ' ' + outcome : outcome;
  }
  const retry = en ? 'Please try again shortly.' : 'Réessaie dans un instant.';
  return (known ? description(category, language) : en ? 'I can’t answer right now.' : 'Je ne peux pas répondre pour le moment.') + ' ' + retry;
}

module.exports = { categoryFor, categoryOf, description, limitation, maintenanceMessages };
