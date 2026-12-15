'use strict';
const { TOOLS, handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
const call = (name, args, deps) => handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, deps);
test('owner tools stay off shared and memory buses', async () => {
  const { handleMcpMessage } = require('../../src/services/mcpSkillBus');
  for (const profile of ['default', 'memory']) {
    const response = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, {}, { profile });
    expect(response.result.tools.some(tool => TOOLS.some(owner => owner.name === tool.name))).toBe(false);
  }
});
test('services preserve structured results and validate fields before effects', async () => {
  const team_brief = jest.fn(async () => ({ authority: 'agentx.core', amountDisplay: '12,34 $' }));
  expect((await call('team_brief', { member: 'comptable' }, { team_brief })).result.structuredContent.amountDisplay).toBe('12,34 $');
  expect((await call('team_brief', { member: 'comptable', collection: 'secrets' }, { team_brief })).result.isError).toBe(true);
  expect((await call('team_brief', { member: 'arbitrary-agent' }, { team_brief })).result.isError).toBe(true);
  expect(team_brief).toHaveBeenCalledTimes(1);
});
test('mail_journal exposes exact digests and continuation only to search', async () => {
  const mail_journal = jest.fn(async input => input);
  const search = { action: 'search', entryId: 'a'.repeat(24), offset: 0 };
  for (const args of [search, { action: 'search', limit: 50, offset: 50 }, { action: 'record', threadId: 'synthetic',
    summary: 'Synthetic receipt', occurredAt: '2026-12-01', preserveExisting: true }]) {
    expect((await call('mail_journal', args, { mail_journal })).result).toMatchObject({ isError: false, structuredContent: args });
  }
  for (const extra of [{ entryId: 'a'.repeat(23) }, { entryId: 'g'.repeat(24) }, { entryId: null },
    { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { offset: '1' }, { offset: 0.1 }, { id: search.entryId }]) {
    expect((await call('mail_journal', { ...search, ...extra }, { mail_journal })).result.isError).toBe(true);
  }
  expect(mail_journal).toHaveBeenCalledTimes(3);
  for (const extra of [{ entryId: search.entryId }, { offset: 0 }]) {
    const result = await call('mail_journal', { action: 'record', threadId: 'synthetic', summary: 'Synthetic invalid',
      occurredAt: new Date().toISOString(), ...extra });
    expect(result.result).toMatchObject({ isError: true, structuredContent: { error: 'MAIL_JOURNAL_INVALID' } });
  }
});
test('the Home Assistant device tool validates each action before any effect', async () => {
  const service = require('../../src/services/homeAssistantDevices');
  const spies = ['list', 'read', 'command'].map(name => jest.spyOn(service, name).mockResolvedValue({ status: 'available' }));
  try {
    expect(TOOLS.find(tool => tool.name === 'home_assistant').annotations.readOnlyHint).toBe(false);
    for (const accepted of [{ action: 'list' }, { action: 'read' }, { action: 'read', room: 'Office' }, { action: 'read', device: 'desk-lamp' },
      { action: 'command', device: 'desk-lamp', command: 'on', brightness: 40 }]) {
      expect((await call('home_assistant', accepted)).result.isError).toBe(false);
    }
    expect(service.command).toHaveBeenCalledWith({ device: 'desk-lamp', command: 'on', brightness: 40 });
    for (const refused of [{}, { action: 'list', device: 'desk-lamp' }, { action: 'read', device: 'desk-lamp', room: 'Office' },
      { action: 'read', command: 'on' }, { action: 'command', command: 'on' }, { action: 'command', device: 'desk-lamp' },
      { action: 'command', device: 'desk-lamp', command: 'toggle' }, { action: 'command', room: 'Office', device: 'desk-lamp', command: 'off' },
      { action: 'command', device: 'light.desk_lamp', command: 'on' }, { action: 'command', device: 'desk-lamp', command: 'on', entityId: 'lock.front_door' },
      { action: 'command', device: 'desk-lamp', command: 'on', brightness: 0 }]) {
      expect((await call('home_assistant', refused)).result.isError).toBe(true);
    }
    expect(spies.map(spy => spy.mock.calls.length)).toEqual([1, 3, 1]);
  } finally { spies.forEach(spy => spy.mockRestore()); }
});
test('the Home Assistant reader takes no device selectors, actions or audience overrides', async () => {
  const service = require('../../src/services/homeAssistantPlug');
  const status = { status: 'partial', state: { value: 'on', reportedAt: '2026-10-12T12:34:56.000Z' }, power: null };
  const read = jest.spyOn(service, 'readPlug').mockResolvedValue(status);
  try {
    expect(TOOLS.find(tool => tool.name === 'home_assistant_plug').annotations.readOnlyHint).toBe(true);
    expect((await call('home_assistant_plug', {})).result.structuredContent).toEqual(status);
    for (const refused of [{ action: 'toggle' }, { entityId: 'switch.other' }, { audience: 'family' }]) {
      expect((await call('home_assistant_plug', refused)).result.isError).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(1);
  } finally { read.mockRestore(); }
});
test('the owner Janitor reader reuses its domain service and rejects extra capabilities', async () => {
  const service = require('../../src/services/janitorReportView');
  const read = jest.spyOn(service, 'readJanitorReportView').mockResolvedValueOnce({ readOnly: true, screenPage: 'diskx' });
  expect((await call('janitor_report_view', {})).result.structuredContent.readOnly).toBe(true);
  expect((await call('janitor_report_view', { approve: true })).result.isError).toBe(true);
  expect((await call('janitor_report_view', { group: 'bad' })).result.isError).toBe(true);
  expect(read).toHaveBeenCalledTimes(1); read.mockRestore();
});
test('unknown failures never expose private transport details', async () => {
  const response = await call('web_search', { query: 'Synthetic' }, { web_search: async () => { throw new Error('private transport'); } });
  expect(response.result).toMatchObject({ isError: true, structuredContent: { error: 'OWNER_TOOL_UNAVAILABLE' } });
  expect(JSON.stringify(response)).not.toContain('private transport');
});
test('relationship inspection uses the same Core owner and rejects ambiguous reads', async () => {
  const service = require('../../src/services/pipelineWorkReferences');
  const lookup = jest.spyOn(service, 'lookup').mockResolvedValueOnce({ matchedCount: 2, tasks: [], truncated: true });
  const reference = { kind: 'github_issue', repository: 'example/project', number: 42 };
  expect((await call('work_relationships', { action: 'lookup', reference, limit: 1 })).result.structuredContent.matchedCount).toBe(2);
  expect(lookup).toHaveBeenCalledWith(reference, 1);
  const invalid = await call('work_relationships', { action: 'lookup', reference, pipelineId: '0001' });
  expect(invalid.result.isError).toBe(true); expect(lookup).toHaveBeenCalledTimes(1);
  lookup.mockRestore();
});
test('authority inspection reuses Core and cannot add a caller identity or grant', async () => {
  const service = require('../../src/services/pipelineWorkAuthorityView');
  const read = jest.spyOn(service, 'read').mockResolvedValueOnce({ schema: 'agentx.work-authority/v1', authorization: 'none' });
  const result = await call('work_authority', { pipelineId: '0991' });
  expect(result.result.structuredContent.authorization).toBe('none');
  expect(read).toHaveBeenCalledWith('0991');
  expect((await call('work_authority', { pipelineId: '0991', authenticated: 'operator' })).result.isError).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
});

test('Life history on the owner bus reuses the Nestor contract and cannot decide or edit (#24)', async () => {
  const life_history = jest.fn(async input => ({ authority: 'agentx.core', operation: input.operation }));
  expect(TOOLS.find(tool => tool.name === 'life_history').inputSchema.properties.operation.enum)
    .toEqual(['search', 'get', 'propose', 'add', 'status']);
  expect((await call('life_history', { operation: 'search', query: 'Synthetic lake' }, { life_history })).result.structuredContent)
    .toEqual({ authority: 'agentx.core', operation: 'search' });
  for (const refused of [{ operation: 'accept', entryId: 'a'.repeat(24) }, { operation: 'refuse' },
    { operation: 'search', query: 'Synthetic', audience: 'family' }, { operation: 'get', entryId: 'not-an-id' }]) {
    expect((await call('life_history', refused, { life_history })).result.isError).toBe(true);
  }
  expect(life_history).toHaveBeenCalledTimes(1);
});
test('Life history default handler routes to the existing proposal service (#24)', async () => {
  const service = require('../../src/services/historyProposalService');
  const operateForNestor = jest.fn(async () => ({ authority: 'agentx.core', pending: 0 }));
  const create = jest.spyOn(service, 'createHistoryProposals').mockReturnValue({ operateForNestor });
  try {
    expect((await call('life_history', { operation: 'status' })).result.structuredContent.pending).toBe(0);
    expect(operateForNestor).toHaveBeenCalledWith({ operation: 'status' });
  } finally { create.mockRestore(); }
});
test('mail recall keeps its envelope and adds bounded links from the shared Core service (#24)', async () => {
  const links = require('../../src/services/ownerContextLinks');
  const recall = jest.spyOn(links, 'recall').mockResolvedValue({ authority: 'agentx.core', query: 'Synthetic', results: [],
    linkStatus: { basis: 'exact_identifiers', complete: true, unavailable: [], truncated: false } });
  try {
    const response = await call('mail_recall', { query: 'Synthetic', limit: 4 });
    expect(response.result.structuredContent.linkStatus.basis).toBe('exact_identifiers');
    expect(recall).toHaveBeenCalledWith('Synthetic', { limit: 4 });
    expect((await call('mail_recall', { query: 'Synthetic', limit: 21 })).result.isError).toBe(true);
    expect(recall).toHaveBeenCalledTimes(1);
  } finally { recall.mockRestore(); }
});

test('context suggestions stay read-only proposals with bounded arguments (#24)', async () => {
  const service = require('../../src/services/ownerContextSuggestions');
  const suggest = jest.spyOn(service, 'suggest').mockResolvedValue({ authority: 'agentx.core', suggestions: [], status: { complete: true, unavailable: [] } });
  try {
    expect(TOOLS.find(tool => tool.name === 'context_suggestions').annotations.readOnlyHint).toBe(true);
    expect((await call('context_suggestions', { limit: 3, horizonDays: 2 })).result.structuredContent.authority).toBe('agentx.core');
    expect(suggest).toHaveBeenCalledWith({ limit: 3, horizonDays: 2 });
    for (const refused of [{ limit: 11 }, { horizonDays: 15 }, { create: true }, { audience: 'family' }]) {
      expect((await call('context_suggestions', refused)).result.isError).toBe(true);
    }
    expect(suggest).toHaveBeenCalledTimes(1);
  } finally { suggest.mockRestore(); }
});
test('living source tools bind owner authority and cannot accept a client audience', async () => {
  const source_catalogue = jest.fn(async () => ({ kind: 'living_source_catalogue', audience: 'owner', sources: [] }));
  const source_read = jest.fn(async () => ({ kind: 'living_source', audience: 'owner', source: 'secretary' }));
  expect((await call('source_catalogue', {}, { source_catalogue })).result.structuredContent.audience).toBe('owner');
  expect((await call('source_read', { source: 'secretary' }, { source_read })).result.isError).toBe(false);
  expect((await call('source_read', { source: 'secretary', audience: 'owner' }, { source_read })).result.isError).toBe(true);
  expect(source_read).toHaveBeenCalledTimes(1);
});

test('owner discovery pages call the existing readers only by reference', async () => {
  const get = async args => (await call('source_catalogue', args)).result;
  const normal = (await get({})).structuredContent;
  expect(normal.kind).toBe('living_source_catalogue');
  const first = (await get({ view: 'discovery', domain: 'mail', limit: 1 })).structuredContent;
  expect(first.entries[0].reader.arguments).toEqual({ source: 'secretary' });
  expect(first.nextCatalogueArgs).toEqual({ view: 'discovery', domain: 'mail', offset: 1, limit: 1 });
  const second = (await get(first.nextCatalogueArgs)).structuredContent;
  expect(second.entries[0].reader).toMatchObject({ tool: 'mail_recall', requires: ['query'] });
  expect(second.nextCatalogueArgs).toBeNull();
  for (const invalid of [{ domain: 'mail' }, { view: 'discovery', audience: 'owner' },
    { view: 'discovery', limit: 11 }, { view: 'discovery', offset: 1001 }]) {
    expect((await get(invalid)).isError).toBe(true);
  }
});
