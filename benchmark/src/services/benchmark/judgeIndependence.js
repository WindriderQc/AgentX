'use strict';

const { modelIdentityKey } = require('../../../../shared/modelNames');

/** Name-based family inferred from the last namespace segment, before the tag. */
function modelFamily(name) {
    const segment = modelIdentityKey(name).split('/').pop().split(':')[0];
    return segment.match(/^[a-z]+/)?.[0] || null;
}

/** Only pass judges that contributed to the selected scoring signal. */
function assessJudgeModels(contenders, judges, judgedRows) {
    const names = new Set(contenders.map(modelIdentityKey).filter(Boolean));
    const families = new Set(contenders.map(modelFamily).filter(Boolean));
    const relations = [...new Set(judges.filter(Boolean))].map(judge => {
        const family = modelFamily(judge);
        const relation = names.has(modelIdentityKey(judge)) ? 'self'
            : families.has(family) ? 'same_family' : 'independent';
        return { judge, family, relation };
    });
    let verdict = 'independent';
    if (!judgedRows) verdict = 'not_applicable';
    else if (relations.some(item => item.relation === 'self')) verdict = 'self';
    else if (relations.some(item => item.relation === 'same_family')) verdict = 'same_family';
    return { method: 'model_name_family', judgedRows, judges: relations, verdict,
        authoritative: verdict === 'not_applicable' || verdict === 'independent' };
}

module.exports = { modelFamily, assessJudgeModels };
