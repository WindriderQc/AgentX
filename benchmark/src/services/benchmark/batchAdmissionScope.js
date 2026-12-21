'use strict';

const logger = require('../../../config/logger');
const { resolveJudgeHost } = require('./judgeHostResolution');
const { normalizeModelName } = require('./modelMetadata');
const { normalizeJudgeNumCtx } = require('../scoring/judgeRuntimeConfig');
const { assertBenchmarkHosts } = require('../../../../shared/benchmarkProtectedHosts');
const { hostUrlKey } = require('../../../../shared/ollamaHostConfig');

const { nativeHarnessHost } = require('./nativeHarnessHost');
const candidateHost = target => nativeHarnessHost(target) || target.host;
const trimHost = host => String(host || '').trim().replace(/\/+$/, '');
const modelKey = name => normalizeModelName(String(name || '')).toLowerCase();

function judgeModelOf(judgeConfig = {}) {
    return judgeConfig.target?.model || judgeConfig.model || require('../qualityScorer').JUDGE_CONFIG.model;
}

/**
 * A separate judge host is shared (#396) only when nothing new loads there:
 * it has no pin, or its pin is the judge. A judge that is not the pin replaces
 * it for the batch under the host claim, whose release restores the pin (#901).
 * Without the host's pins (Core unreachable) the host is reserved.
 */
function judgeSharesHost(hostPins, host, judgeModel) {
    if (!(hostPins instanceof Map)) return false;
    const pins = hostPins.get(trimHost(host)) || [];
    return pins.length === 0 || pins.some(pin => modelKey(pin) === modelKey(judgeModel));
}

// A batch's admission intent is immutable. Creation, execution and resume
// include its judge from the start, even when only some targets remain pending.
function batchAdmissionScope(targets, judgeConfig = {}, { hostPins = null } = {}) {
    const hosts = (targets || []).map(candidateHost).filter(Boolean);
    const externalJudge = judgeConfig.target?.executionKind
        && judgeConfig.target.executionKind !== 'ollama';
    const judgeHosts = externalJudge ? [] : (hosts.length ? hosts : [''])
        .map(host => resolveJudgeHost(host, judgeConfig).judgeHost).filter(Boolean);
    const judgeModel = externalJudge ? null : judgeModelOf(judgeConfig);
    return {
        hosts: [...new Set([...hosts, ...judgeHosts])],
        sharedHosts: [...new Set(judgeHosts.filter(host => !hosts.includes(host)
            && judgeSharesHost(hostPins, host, judgeModel)))],
        kind: externalJudge || (targets || []).some(target => target.executionKind !== 'ollama' && !nativeHarnessHost(target))
            ? 'benchmark-cloud' : 'benchmark'
    };
}

async function loadPreferences({ getDedicationStatuses = require('../../clients/coreApiClient').getDedicationStatuses } = {}) {
    try {
        return await getDedicationStatuses();
    } catch (error) {
        logger.warn('Host pins unavailable; a separate judge host is reserved', { error: error.message });
        return null;
    }
}

function pinNames(statuses) {
    return !Array.isArray(statuses) ? null : new Map(statuses.map(status => [trimHost(status.host || status.hostUrl),
        (status.pinnedModels || []).map(pin => pin?.model || pin?.name || pin).filter(Boolean)]));
}

async function loadHostPins(deps) {
    return pinNames(await loadPreferences(deps));
}

function judgeIntents(config) {
    const { JUDGE_CONFIG } = require('../qualityScorer');
    const multi = config.multi_judge;
    const judges = multi?.enabled ? [config, ...(multi.judges || []), multi.tiebreaker] : [config];
    return judges.filter(judge => judge && judge.target?.executionKind !== 'harness'
        && (judge.host || judge.target?.host)).map(judge => ({
        host: judge.host || judge.target?.host,
        model: judgeModelOf(judge),
        numCtx: normalizeJudgeNumCtx(judge.num_ctx ?? JUDGE_CONFIG.num_ctx)
    }));
}

/** The admission scope, reading the pins only when the batch has a separate judge host. */
async function resolveBatchAdmissionScope(targets, judgeConfig = {}, deps = {}) {
    judgeConfig ??= {};
    let scope = batchAdmissionScope(targets, judgeConfig);
    const separate = scope.hosts.filter(host => !(targets || []).some(target => candidateHost(target) === host));
    const statuses = separate.length ? await loadPreferences(deps) : null;
    if (separate.length) scope = batchAdmissionScope(targets, judgeConfig, { hostPins: pinNames(statuses) });
    if (process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS?.trim()) {
        const executionHosts = new Set((targets || []).map(target => hostUrlKey(candidateHost(target))));
        scope.sharedHosts = scope.sharedHosts.filter(host => !executionHosts.has(hostUrlKey(host)));
        scope.judges = judgeIntents(judgeConfig);
        await assertBenchmarkHosts({ ...scope, loadPins: () => statuses });
    }
    return scope;
}

module.exports = { batchAdmissionScope, resolveBatchAdmissionScope, judgeSharesHost, loadHostPins, judgeModelOf };
