'use strict';
const { forAudience } = require('../../src/services/livingSourceService');
const now = () => new Date('2026-11-10T12:00:00Z');
const weather = { fetchedAt: '2026-11-10T11:55:00Z', temperatureC: 0, condition: 'Cloudy' };
const ambient = { weather: jest.fn(async () => weather) };

test('same registry, owner-only records never discoverable or read by household', async () => {
  const brief = jest.fn();
  const family = forAudience('household', { brief });
  expect(family.catalogue().sources.map(row => row.source)).toEqual(['weather', 'agentx']);
  expect(forAudience('owner').catalogue().sources.map(row => row.source)).toEqual(['weather', 'agentx', 'secretary', 'comptable']);
  for (const source of ['secretary', 'comptable', 'constructor', '__proto__', '/etc/passwd']) {
    await expect(family.read({ source })).rejects.toMatchObject({ code: 'SOURCE_NOT_AVAILABLE' });
  }
  expect(brief).not.toHaveBeenCalled();
  expect(() => forAudience('child-selected-owner')).toThrow();
  await expect(family.read({ source: 'weather', audience: 'owner' })).rejects.toMatchObject({ code: 'SOURCE_ARGUMENT_INVALID' });
});

test('weather has matching content across audiences, native timestamp and no private fields', async () => {
  const injected = { weather: async () => ({ ...weather, lat: 40, secret: 'not permitted', temperatureC: 0 }) };
  const owner = await forAudience('owner', { ambient: injected, now }).read({ source: 'weather' });
  const family = await forAudience('household', { ambient: injected, now }).read({ source: 'weather' });
  expect(owner.data).toEqual(family.data);
  expect(family).toMatchObject({ status: 'available', sourceUpdatedAt: '2026-11-10T11:55:00.000Z', complete: true });
  expect(JSON.stringify(family)).not.toContain('not permitted');
  expect(family.data).not.toHaveProperty('lat');
  expect(family.data.temperatureC).toBe(0);
});

test.each([
  ['2026-11-10T10:00:00Z', 'stale'],
  ['2026-11-10T12:10:00Z', 'unavailable'],
  [null, 'unavailable']
])('weather freshness %s remains %s', async (fetchedAt, status) => {
  const result = await forAudience('household', { ambient: { weather: async () => ({ ...weather, fetchedAt }) }, now }).read({ source: 'weather' });
  expect(result.status).toBe(status);
});

test('a failed read does not leak secrets or pretend cached success', async () => {
  const result = await forAudience('owner', { ambient: { weather: async () => { throw Error('secret-password'); } }, now }).read({ source: 'weather' });
  expect(result).toMatchObject({ status: 'unavailable', data: null, lastSuccessfulReadAt: null, error: 'SOURCE_READ_UNAVAILABLE' });
  expect(JSON.stringify(result)).not.toContain('secret-password');
});

test('AgentX source projects only named service reachability, never raw reports', async () => {
  const reportsClient = { fetchBenchmarkAnalyticsSummary: async () => ({ secret: 'private records' }), fetchRagStatus: async () => null };
  const result = await forAudience('household', { reportsClient, now }).read({ source: 'agentx' });
  expect(result.status).toBe('partial');
  expect(result.data.services).toEqual({ core: 'reachable', benchmark: 'reachable', rag: 'unavailable' });
  expect(JSON.stringify(result)).not.toContain('private records');
});

test('large producer content has lossless continuation and revision checks', async () => {
  const snapshot = { asOf: now().toISOString(), since: '2026-11-08T12:00:00.000Z', sections: { mail: { text: 'é😀'.repeat(1000), pagination: { hasMore: true, nextOffset: 20 } } } };
  const brief = jest.fn(async () => snapshot);
  const service = forAudience('owner', { brief, now });
  const first = await service.read({ source: 'secretary', section: 'mail', pageChars: 257 });
  expect(first.complete).toBe(false);
  expect(first.nextOffset).toBeGreaterThan(0);
  let text = first.text, page = first;
  while (page.nextOffset !== null) {
    page = await service.read({ ...page.nextReadArgs, offset: page.nextOffset, expectedHash: first.contentHash });
    text += page.text;
  }
  expect(JSON.parse(text).sections).toEqual(snapshot.sections);
  expect(first.nextReadArgs.asOf).toBe(snapshot.asOf);
  await expect(service.read({ source: 'secretary', offset: 257 })).rejects.toMatchObject({ code: 'SOURCE_ARGUMENT_INVALID' });
  snapshot.sections.mail.text += ' changed';
  await expect(service.read({ ...first.nextReadArgs, offset: first.nextOffset, expectedHash: first.contentHash })).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
});

test('producer record pagination is separate from transport pagination', async () => {
  const brief = jest.fn(async input => ({ asOf: input.asOf, sections: {} }));
  await forAudience('owner', { brief, now }).read({ source: 'comptable', section: 'pendingAlerts', recordOffset: 100, limit: 50, asOf: now().toISOString() });
  expect(brief).toHaveBeenCalledWith({ member: 'comptable', section: 'pendingAlerts', offset: 100, limit: 50, asOf: now().toISOString() });
});

test('invalid bounds and unsupported arguments refuse without source I/O', async () => {
  const read = jest.fn();
  const service = forAudience('household', { ambient: { weather: read }, now });
  for (const input of [{ pageChars: 0 }, { offset: -1 }, { expectedHash: 'bad' }, { section: 'secret' }]) {
    await expect(service.read({ source: 'weather', ...input })).rejects.toMatchObject({ code: 'SOURCE_ARGUMENT_INVALID' });
  }
  expect(read).not.toHaveBeenCalled();
});

test('catalogue and envelopes share one bounded reading contract without invoking producers', async () => {
  const brief = jest.fn();
  const owner = forAudience('owner', { brief, now }).catalogue();
  const family = forAudience('household', { brief, now }).catalogue();
  expect(JSON.stringify(owner).length).toBeLessThan(4000);
  expect(JSON.stringify(family).length).toBeLessThan(4000);
  for (const catalogue of [owner, family]) {
    for (const row of catalogue.sources) expect(row).toMatchObject({ answers: expect.any(String), notFor: expect.any(String) });
    expect(catalogue.reading).toBe(owner.reading);
    expect(catalogue.reading.timestamps.readAt).toMatch(/never proof the content is current/);
    expect(catalogue.reading.timestamps.sourceUpdatedAt).toMatch(/null means the source exposes none/);
  }
  expect(family.sources.map(row => row.source)).toEqual(['weather', 'agentx']);
  expect(brief).not.toHaveBeenCalled();
});

test('fresh read of old content stays available, never described as current', async () => {
  const ambient = { weather: async () => ({ ...weather, fetchedAt: '2026-11-10T11:59:00Z', observedAt: '2026-11-09T11:55:00Z' }) };
  const result = await forAudience('owner', { ambient, now }).read({ source: 'weather' });
  expect(result).toMatchObject({ status: 'available', complete: true, readAt: '2026-11-10T12:00:00.000Z' });
  expect(result.freshness).toMatchObject({ observationAgeMs: 86700000, observationFreshness: 'unknown' });
  expect(result.freshness.warning).toMatch(/current observation freshness is not established/);
  expect(result.reading).toBe(forAudience('owner', { ambient, now }).catalogue().reading);
});

test('unavailable brief read keeps unknown freshness with explicit evidence', async () => {
  const brief = jest.fn(async () => ({ sections: { mail: { unavailable: 'Source unavailable' } } }));
  const result = await forAudience('owner', { brief, now }).read({ source: 'secretary' });
  expect(result).toMatchObject({ status: 'unavailable', sourceUpdatedAt: null });
  expect(result.producerEvidence.recordUpdatedAt).toBeNull();
  expect(result.reading.timestamps.producerEvidence).toMatch(/missing evidence, never absence/);
});

test('partial page keeps the guidance contract and a changed source still refuses', async () => {
  const snapshot = { sections: { mail: { text: 'x'.repeat(3000) } } };
  const brief = jest.fn(async () => snapshot);
  const service = forAudience('owner', { brief, now });
  const first = await service.read({ source: 'secretary', pageChars: 256 });
  expect(first).toMatchObject({ complete: false, answers: expect.any(String), notFor: expect.any(String) });
  expect(first.reading).toBe(service.catalogue().reading);
  snapshot.sections.mail.text += ' changed';
  await expect(service.read({ ...first.nextReadArgs, offset: first.nextOffset, expectedHash: first.contentHash }))
    .rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
});

test('read envelopes repeat the exact catalogue guidance for every visible source', async () => {
  const brief = jest.fn(async () => ({ sections: {} }));
  const service = forAudience('owner', { brief, now,
    ambient: { weather: async () => weather },
    reportsClient: { fetchBenchmarkAnalyticsSummary: async () => ({}), fetchRagStatus: async () => ({}) } });
  const catalogue = service.catalogue();
  for (const row of catalogue.sources) {
    const result = await service.read({ source: row.source });
    expect(result.answers).toBe(row.answers);
    expect(result.notFor).toBe(row.notFor);
    expect(result.reading).toBe(catalogue.reading);
  }
  expect(brief).toHaveBeenCalledTimes(2);
});

test('owner catalogue carries a compact pipeline_artifacts pointer, household has none', () => {
  const owner = forAudience('owner').catalogue();
  const family = forAudience('household').catalogue();
  expect(owner.pipelineArtifacts).toEqual({ tool: 'pipeline_artifacts', requiredArgument: 'pipelineId' });
  expect(family).not.toHaveProperty('pipelineArtifacts');
  expect(family.sources.map(row => row.source)).toEqual(['weather', 'agentx']);
  expect(owner.sources.map(row => row.source)).toEqual(['weather', 'agentx', 'secretary', 'comptable']);
});

test('failed sole or all brief sections do not claim a successful read', async () => {
  for (const sections of [{ mail: { unavailable: 'Source unavailable' } },
    { mail: { unavailable: 'Source unavailable' }, actions: { unavailable: 'Source unavailable' } }]) {
    const result = await forAudience('owner', { brief: async () => ({ sections }), now }).read({ source: 'secretary' });
    expect(result).toMatchObject({ status: 'unavailable', lastSuccessfulReadAt: null });
  }
  const partial = await forAudience('owner', { brief: async () => ({ sections: { mail: { unavailable: 'Source unavailable' }, actions: [] } }), now }).read({ source: 'secretary' });
  expect(partial.status).toBe('partial');
});

test('only an explicit current read refreshes missing prepared coverage', async () => {
  const readCurrent = jest.fn(async () => weather);
  const source = forAudience('owner', { now, ambient: { preparedWeather: async () => null, weather: readCurrent } });
  for (const section of ['forecast', 'alerts']) {
    expect(await source.read({ source: 'weather', section })).toMatchObject({ status: 'unavailable',
      producerEvidence: { mode: 'prepared_read', lastSuccessfulRetrievalAt: null } });
  }
  expect(readCurrent).not.toHaveBeenCalled();
  expect(await source.read({ source: 'weather' })).toMatchObject({ status: 'available', data: { temperatureC: 0 } });
  expect(readCurrent).toHaveBeenCalledTimes(1);
});

test('an observation first reported after its own retrieval has no attested time on either reading path', async () => {
  const { preparedBulletin, projectBulletin } = require('../../src/services/livingSourceWeather');
  const current = { temperatureC: 2, observedAt: '2026-11-10T11:59:00Z' };
  const fetchedAt = '2026-11-10T11:55:00Z';
  const prepared = projectBulletin(preparedBulletin({ preparedStatus: 'fresh', fetchedAt, current }), now(), 'UTC');
  for (const deps of [{ preparedWeather: async () => prepared }, { weather: async () => ({ ...current, fetchedAt }) }]) {
    const result = await forAudience('household', { ambient: deps, now }).read({ source: 'weather' });
    expect(result).toMatchObject({ status: 'available', data: { temperatureC: 2, observedAt: null },
      freshness: { observationAgeMs: null }, producerEvidence: { observedAt: null } });
  }
});

test.each(['2026-02-30T11:48:00Z', '2026-05-10T11:48:00'])('explicit current read leaves the invalid or unzoned observation %s undated', async observedAt => {
  const reading = await forAudience('household', { ambient: { weather: async () => ({ ...weather, observedAt }) }, now }).read({ source: 'weather' });
  expect(reading).toMatchObject({ status: 'available', data: { observedAt: null }, freshness: { observationAgeMs: null } });
});

test('refreshes an explicitly requested stale observation and preserves the best dated result on failure', async () => {
  const { projectWeather } = require('../../src/services/livingSourceWeather');
  const old = projectWeather({ fetchedAt: '2026-11-10T10:00:00Z', observedAt: '2026-11-10T09:59:00Z', temperatureC: 3 }, now());
  const readCurrent = jest.fn().mockResolvedValueOnce({ ...weather, observedAt: '2026-11-10T11:50:00Z' })
    .mockRejectedValueOnce(new Error('private outage')).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...weather, observedAt: '2026-11-09T07:00:00Z' }).mockResolvedValueOnce(weather);
  const service = forAudience('household', { now, ambient: { preparedWeather: async () => ({ current: old }), weather: readCurrent } });
  const current = () => service.read({ source: 'weather', section: 'current' });
  expect(await current()).toMatchObject({ status: 'available', data: { temperatureC: 0 } });
  for (let i = 0; i < 4; i++) {
    expect(await current()).toMatchObject({ status: 'stale', sourceUpdatedAt: old.sourceUpdatedAt, data: old.data });
  }
});

test('a weather citation survives retrieval of the same reading, but a corrected measurement invalidates it', async () => {
  let record = { ...weather, observedAt: '2026-11-09T11:00:00Z' };
  const owner = forAudience('owner', { now, ambient: { weather: async () => record } });
  const first = await owner.read({ source: 'weather' });
  const recheck = { ...first.nextReadArgs, previousRevision: first.revision.token };
  record = { ...record, fetchedAt: now().toISOString() };
  const reread = await owner.read(recheck);
  expect(reread.revision).toMatchObject({ comparison: 'unchanged', observedAt: '2026-11-09T11:00:00.000Z' });
  expect(reread.contentHash).not.toBe(first.contentHash);
  record.temperatureC = -4;
  expect((await owner.read(recheck)).revision.comparison).toBe('changed');
  expect((await forAudience('household', { now, ambient: { weather: async () => record } }).read(recheck)).revision.comparison)
    .toBe('different_scope');
});

test('corrected or removed records invalidate only the selected native page; loss of access is unverified', async () => {
  const sections = { mail: { entries: [{ text: 'Wednesday' }] }, flaggedForOwner: { actions: [] } };
  const brief = async ({ section, asOf }) => ({ asOf: asOf || now().toISOString(), sections: { [section]: sections[section] } });
  const owner = forAudience('owner', { brief, now });
  const first = await owner.read({ source: 'secretary', section: 'mail' });
  const recheck = { ...first.nextReadArgs, previousRevision: first.revision.token };
  sections.flaggedForOwner.actions.push({ action: 'different projection' });
  expect((await owner.read(recheck)).revision.comparison).toBe('unchanged');
  expect((await owner.read({ ...recheck, recordOffset: 20 })).revision.comparison).toBe('different_scope');
  sections.mail.entries = [];
  expect((await owner.read(recheck)).revision.comparison).toBe('changed');
  sections.mail.unavailable = true;
  expect((await owner.read(recheck)).revision).toMatchObject({ token: null, comparison: 'unverified' });
  await expect(forAudience('household', { brief, now }).read(recheck)).rejects.toMatchObject({ code: 'SOURCE_NOT_AVAILABLE' });
  await expect(owner.read({ source: 'secretary', previousRevision: 'malformed' })).rejects.toMatchObject({ code: 'SOURCE_ARGUMENT_INVALID' });
});
