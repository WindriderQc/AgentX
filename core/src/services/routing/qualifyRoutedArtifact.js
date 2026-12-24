'use strict';

const { getModelReadiness } = require('../modelReadinessService');
const { resolveHostKey } = require('../modelRouter');
const { REJECTION_REASONS, ROUTE_OUTCOME_CODES, ROUTE_OUTCOME_STAGES } = require('./routeDecision');

// Preserve the exact routed artifact in the trace, including readiness refusals.
async function qualifyRoutedArtifact({ useAdapted, model, target, routedHostKey, routingTrace, requireProfile }) {
    // Exact-artifact invariant: never rewrite the caller-selected model tag.
    if (useAdapted === true) {
        return {
            status: 400,
            outcomeStage: ROUTE_OUTCOME_STAGES.POLICY,
            outcomeCode: ROUTE_OUTCOME_CODES.ADAPTED_MODEL_RETIRED,
            rejections: [{
                model,
                host: routedHostKey || resolveHostKey(target),
                hostUrl: target,
                reason: REJECTION_REASONS.POLICY_EXCLUDED,
            }],
            payload: {
                status: 'error',
                code: 'ADAPTED_MODEL_RESOLUTION_RETIRED',
                message: 'useAdapted is retired; request the exact installed model tag explicitly'
            },
        };
    }
    const artifactResolution = {
        source: 'exact_artifact',
        requested: model,
        resolved: model,
        rewritten: false
    };
    routingTrace.artifactResolution = artifactResolution;

    if (requireProfile) {
        const readinessState = await getModelReadiness(model, target);
        if (readinessState.readiness?.isReady !== true) {
            return {
                status: 409,
                outcomeStage: ROUTE_OUTCOME_STAGES.QUALIFICATION,
                outcomeCode: ROUTE_OUTCOME_CODES.MODEL_PROFILE_REQUIRED,
                rejections: [{
                    model,
                    host: routedHostKey || resolveHostKey(target),
                    hostUrl: target,
                    reason: REJECTION_REASONS.CAPABILITY_UNQUALIFIED,
                }],
                payload: {
                    status: 'error',
                    message: `Model "${model}" is not profiled on the selected host. Enable profiling first or disable REQUIRE_PROFILED_MODELS.`,
                    data: {
                        model,
                        host: target,
                        readiness: readinessState.readiness
                    }
                },
            };
        }
    }
    return null;
}

module.exports = { qualifyRoutedArtifact };
