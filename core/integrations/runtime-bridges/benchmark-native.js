'use strict';

const { createHash } = require('node:crypto');
const { assertBenchmarkHosts } = require('../../../shared/benchmarkProtectedHosts');
const { PRINCIPAL_MODEL_ALIAS } = require('./principal-model');
const { applyRoutingHeaders, requestAbort, sendRuntimeError } = require('./common');

function requireValue(ok, code, statusCode = 409) {
  if (!ok) throw Object.assign(new Error(code), { code, statusCode });
}

// This alias is scoped to the operator-selected Benchmark host. Never borrow
// the household route. A new or ambiguous host pin invalidates the cell.
async function principal(routing, host) {
  requireValue(typeof host === 'string' && host, 'BENCHMARK_HOST_REQUIRED', 400);
  await assertBenchmarkHosts({ hosts: [host] });
  const snapshot = await routing.getEffectiveSnapshot({ includeCatalog: false, configuredOnly: true });
  const preference = snapshot.hostPreferences.find(p => p.hostUrl === host);
  const pins = preference?.pinnedModels.filter(p => p.model && p.contextSize > 0);
  requireValue(pins?.length === 1, 'BENCHMARK_PIN_UNAVAILABLE');
  const { model, contextSize: contextWindow } = pins[0];
  const modelVersion = createHash('sha256').update(model).digest('hex');
  return { alias: PRINCIPAL_MODEL_ALIAS, model, modelVersion, host, contextWindow };
}

function registerBenchmarkNative({ express, runtimeServices, logger }) {
  const router = express.Router();
  router.get('/', async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      return res.json(await principal(runtimeServices.routing, req.query.host));
    } catch (error) {
      return sendRuntimeError(res, error, logger, 'Benchmark native pin');
    }
  });
  router.post('/chat', async (req, res) => {
    const abort = requestAbort(req, res);
    let turn;
    try {
      let claims;
      try { claims = JSON.parse(req.get('x-agentx-benchmark-claims')); } catch { /* refused below */ }
      requireValue(Array.isArray(claims) && claims.length && claims.every(c => c?.budgetId),
        'BENCHMARK_CELL_BUDGET_REQUIRED');
      const { model, modelVersion, host, contextWindow, messages, tools, parameters } = req.body || {};
      const pin = await principal(runtimeServices.routing, host);
      requireValue(model === pin.alias && host === pin.host && contextWindow === pin.contextWindow
        && modelVersion === pin.modelVersion, 'BENCHMARK_PIN_DRIFT');
      requireValue(claims.some(c => c.host === host), 'BENCHMARK_PIN_CLAIM_REQUIRED');
      requireValue(Array.isArray(messages) && messages.length && Array.isArray(tools)
        && Number.isSafeInteger(parameters?.maxTokens) && parameters.maxTokens > 0
        && typeof parameters.thinking === 'boolean', 'BENCHMARK_TURN_INVALID', 400);
      const options = { num_ctx: contextWindow };
      for (const [key, value] of Object.entries({ temperature: parameters.temperature,
        top_p: parameters.topP, seed: parameters.seed })) {
        if (Number.isFinite(value)) options[key] = value;
      }
      requireValue(runtimeServices.benchmarkCellBudgets, 'BENCHMARK_CELL_BUDGET_UNAVAILABLE');
      turn = runtimeServices.benchmarkCellBudgets.reserve(claims, { messages, tools, numPredict: parameters.maxTokens });
      options.num_predict = turn.numPredict;
      const result = await runtimeServices.inference.execute({
        mode: 'chat', stream: false, model: pin.model, messages, tools, options, think: parameters.thinking,
        exclusiveHost: false, callerDetail: 'benchmark-hermes-native'
      }, {
        signal: abort.signal, hostUrl: host,
        benchmarkClaims: claims, consumerContract: 'benchmark-service-v1'
      });
      const { body, metadata } = result;
      requireValue(result.ok && body?.done === true && body.message?.role === 'assistant'
        && Number.isSafeInteger(body.prompt_eval_count) && Number.isSafeInteger(body.eval_count),
      'BENCHMARK_TURN_INCOMPLETE', 502);
      const window = metadata?.inferenceContract?.contextBudget?.windowTokens || metadata?.options?.num_ctx;
      requireValue(metadata?.model === pin.model && body.model === pin.model
        && metadata.hostUrl === host && window === contextWindow, 'BENCHMARK_RUNTIME_DRIFT');
      turn.settle({ complete: true, inputTokens: body.prompt_eval_count, outputTokens: body.eval_count,
        toolCalls: body.message.tool_calls?.length || 0 });
      turn = null;
      applyRoutingHeaders(res, metadata);
      return res.json(body);
    } catch (error) {
      turn?.settle({ complete: false });
      return sendRuntimeError(res, error, logger, 'Benchmark native turn');
    } finally {
      abort.cleanup();
    }
  });
  return router;
}

module.exports = { registerBenchmarkNative };
