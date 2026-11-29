import test from 'node:test';
import assert from 'node:assert/strict';
import { registerFinanceHandoff } from '../finance-handoff.js';

const child = { agentId: 'books', sessionKey: 'agent:books:subagent:example' };
function hooks(plugins = { entries: { 'finance-ledger': { config: { agentIds: ['books'] } } } }) {
  const result = {};
  registerFinanceHandoff({ config: { plugins }, on(name, hook) { result[name] = hook; } });
  return result;
}

test('only the configured ledger child prepares a compact handoff', () => {
  const { before_prompt_build: prompt, before_agent_finalize: finalize } = hooks();
  assert.match(prompt({}, child).appendSystemContext, /ledger receipt/);
  for (const ctx of [{ ...child, sessionKey: 'agent:books:main' }, { ...child, agentId: 'other' },
    { ...child, sessionKey: 'agent:other:subagent:example' }, { ...child, sessionKey: 'agent:books:subagent:' }]) {
    assert.equal(prompt({}, ctx), undefined);
    assert.equal(finalize({ lastAssistantMessage: 'x'.repeat(513) }, ctx), undefined);
  }
  for (const plugins of [{}, { entries: { 'finance-ledger': { enabled: false } } },
    { allow: ['other'], entries: { 'finance-ledger': {} } }]) assert.deepEqual(hooks(plugins), {});
});

test('an overlong handoff gets a bounded revision before SDK escaping and truncation', () => {
  const finalize = hooks().before_agent_finalize;
  const event = { sessionKey: child.sessionKey, lastAssistantMessage: '😀'.repeat(254) + '<' };
  assert.equal(finalize(event, child), undefined);
  const long = { ...event, lastAssistantMessage: event.lastAssistantMessage + '>' };
  const result = finalize(long, child);
  assert.equal(result.action, 'revise');
  assert.equal(result.retry.maxAttempts, 1);
  assert.match(result.retry.instruction, /existing evidence only/);
  assert.equal(finalize({ ...long, sessionKey: 'agent:books:main' }, child), undefined);
});
