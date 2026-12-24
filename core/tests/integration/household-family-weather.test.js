'use strict';

jest.mock('../../src/services/dataServiceClient', () => ({
  ...jest.requireActual('../../src/services/dataServiceClient'),
  fetchData: jest.fn()
}));
jest.mock('../../src/extensions/trustedRuntimeServices', () => {
  const actual = jest.requireActual('../../src/extensions/trustedRuntimeServices');
  const execute = jest.fn(async () => ({ ok: true, body: { response: 'Réponse synthétique.' } }));
  return { ...actual, executeForTest: execute,
    createTrustedRuntimeServices: (...args) => ({ ...actual.createTrustedRuntimeServices(...args), inference: require('../fixtures/local-model-offer.cjs').localInference(execute) }) };
});

const request = require('supertest');
const createFamilyAmbient = jest.spyOn(require('../../surfaces/household/family-ambient'), 'createFamilyAmbient');
const { app } = require('../../src/app');
const { fetchData } = require('../../src/services/dataServiceClient');
const { executeForTest } = require('../../src/extensions/trustedRuntimeServices');

const base = '/api/voice-personas/family/sessions';
let fetchedAt, observedAt;

beforeAll(() => {
  fetchedAt = new Date().toISOString();
  observedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fetchData.mockImplementation(async path => {
    if (path !== '/api/v1/livedata/ec-weather') throw new Error('No synthetic data for this path');
    return { response: { ok: true }, body: { status: 'success', data: {
      fetchedAt, current: { observedAt, temperatureC: 14, condition: 'Nuageux' }
    } } };
  });
});

function weatherClarification(prompt) {
  return prompt.split('\n').find(line => /weather|météo/i.test(line) && /clarif|rephras|reformul/i.test(line));
}

async function startSession() {
  const created = await request(app).post(base)
    .send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201);
  return created.body.data.session.sessionId;
}

async function voiceTurn(sessionId, text) {
  const before = executeForTest.mock.calls.length;
  await request(app).post(`${base}/${sessionId}/turns/text`)
    .send({ text, channel: 'voice', stream: true }).expect(200);
  expect(executeForTest.mock.calls).toHaveLength(before + 1);
  return executeForTest.mock.calls.at(-1)[0].messages.at(-1).content;
}

test('the Family voice session supplies a dated observation when the speaker asks or asks again politely', async () => {
  const sessionId = await startSession();
  for (const text of ['Quelle météo il fait DEHORS ?', 'Quelle météo fait-il dehors ?',
    'Quelle est la météo, s’il te plaît ?', 'Peux-tu me redire la météo, s’il te plaît ?']) {
    const prompt = await voiceTurn(sessionId, text);
    expect(prompt).toContain('"temperatureC":14');
    expect(prompt).toContain('lead with the temperature and conditions');
    expect(prompt).not.toContain('start the spoken reply with');
    expect(prompt).toContain(`"observedAt":"${observedAt}"`);
    expect(prompt).toContain(`"fetchedAt":"${fetchedAt}"`);
  }
  expect(fetchData.mock.calls.filter(([path]) => path === '/api/v1/livedata/ec-weather')).toHaveLength(1);
});

test('the observation time stays available in a spoken follow-up from the same Family session', async () => {
  const sessionId = await startSession();
  for (const text of ['À quelle heure ?', 'À quelle heure a été pris le relevé ?', 'De quand date le relevé météo ?']) {
    await voiceTurn(sessionId, 'La météo, s’il te plaît.');
    const prompt = await voiceTurn(sessionId, text);
    expect(prompt).toContain(`"observedAt":"${observedAt}"`);
    expect(prompt).toContain(`"fetchedAt":"${fetchedAt}"`);
    expect(prompt).not.toContain('"temperatureC":14');
    expect(prompt).toMatch(/"observedAtLocal":"\d{4}-\d{2}-\d{2} \d{2}:\d{2}"/);
  }
  await voiceTurn(sessionId, 'Parle-moi du relevé bancaire.');
  expect(await voiceTurn(sessionId, 'De quand date le relevé ?')).not.toContain('"temperatureC":14');
});

test('an ambiguous spoken weather fragment gets clarification guidance without an observation or a source failure', async () => {
  const sessionId = await startSession();
  await voiceTurn(sessionId, 'Quelle est la météo ?');
  await voiceTurn(sessionId, 'Raconte-moi une petite histoire.');
  const ambient = createFamilyAmbient.mock.results.at(-1).value;
  const weather = jest.spyOn(ambient, 'weather').mockClear();
  const forecast = jest.spyOn(ambient, 'forecastTomorrow').mockClear();
  const prompt = await voiceTurn(sessionId, 'Euh, c’est un peu jeudi dans la météo, s’il te plaît.');
  expect(weather).not.toHaveBeenCalled();
  expect(forecast).not.toHaveBeenCalled();
  expect(prompt).not.toMatch(/"temperatureC":14|current conditions are unavailable or outdated|no verified daytime forecast coverage/);
  expect(weatherClarification(prompt) || '').toMatch(/ask|question|demande/i);
});

test('weather mentions and clear requests outside local current coverage keep their meaning', async () => {
  const sessionId = await startSession();
  const ambient = createFamilyAmbient.mock.results.at(-1).value;
  const weather = jest.spyOn(ambient, 'weather').mockClear();
  const forecast = jest.spyOn(ambient, 'forecastTomorrow').mockClear();
  for (const text of ['Raconte-moi une histoire sur la météo.', 'Je ne veux pas la météo, merci.',
    'Quelle météo fait-il à Toulouse ?', 'Quelle sera la météo jeudi ?']) {
    const prompt = await voiceTurn(sessionId, text);
    expect(prompt).not.toMatch(/"temperatureC":14|current conditions are unavailable or outdated|no verified daytime forecast coverage/);
    const guidance = weatherClarification(prompt);
    if (guidance) expect(guidance).toMatch(/(?:if|when|si)\b[^.!?]*(?:unclear|ambiguous|ambigu|incertain)/i);
    expect(weather).not.toHaveBeenCalled();
    expect(forecast).not.toHaveBeenCalled();
  }
  const tomorrow = await voiceTurn(sessionId, 'Peux-tu me dire la météo de demain, s’il te plaît ?');
  expect(forecast).toHaveBeenCalledTimes(1);
  expect(weather).not.toHaveBeenCalled();
  expect(tomorrow).toContain('no verified daytime forecast coverage');
});

test.each(['false', 'true'])('the local Family route answers covered weather requests with native source filtering %s', async nativeFilter => {
  const grants = ['iss_passes', 'web_search', 'network_devices'];
  const previous = process.env.HOUSEHOLD_FAMILY_TOOLS;
  const previousFilter = process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY;
  process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = nativeFilter;
  process.env.HOUSEHOLD_FAMILY_TOOLS = grants.join(',');
  try {
    const sessionId = await startSession();
    for (const text of ['Quelle météo fait-il dehors ?', 'Peux-tu me redire la météo, s’il te plaît ?']) {
      executeForTest.mockResolvedValueOnce({ ok: true, body: { message: { content: 'Il fait 14 degrés et le ciel est nuageux.' } } });
      const before = executeForTest.mock.calls.length;
      const response = await request(app).post(`${base}/${sessionId}/turns/text`).send({ text, channel: 'voice', stream: true }).expect(200);
      const events = response.text.trim().split('\n').map(line => JSON.parse(line));
      expect(events.find(row => row.type === 'done').data.reply.text).toContain('14 degrés');
      expect(executeForTest.mock.calls).toHaveLength(before + 1);
      const body = executeForTest.mock.calls.at(-1)[0];
      expect(body.tools.map(tool => tool.function.name).sort()).toEqual(['family_kitchen_timer', 'family_open_view', 'iss_passes', 'network_devices']);
      expect(body.messages[0].content).not.toMatch(/use web_search/i);
      expect(body.messages.at(-1).content).toContain('"temperatureC":14');
      expect(body.messages.at(-1).content).toContain('Answer this request directly');
    }
    const ambient = createFamilyAmbient.mock.results.at(-1).value;
    for (const reading of [null, { observedAt, fetchedAt, temperatureC: 14 },
      { observedAt: new Date(Date.now() - 4 * 3600000).toISOString(), fetchedAt, temperatureC: 14, condition: 'Nuageux' }]) {
      jest.spyOn(ambient, 'weather').mockResolvedValueOnce(reading);
      await voiceTurn(sessionId, 'Quelle météo fait-il dehors ?');
      expect(executeForTest.mock.calls.at(-1)[0].tools.map(tool => tool.function.name).sort()).toEqual([...grants, 'family_kitchen_timer', 'family_open_view'].sort());
    }
    for (const text of ['Cherche la météo sur le web.', 'Quelle météo fait-il à Lyon ?', 'Quelle est la météo demain ?',
      'Donne-moi la météo et le prochain passage de la station spatiale.']) {
      await voiceTurn(sessionId, text);
      expect(executeForTest.mock.calls.at(-1)[0].tools.map(tool => tool.function.name).sort()).toEqual([...grants, 'family_kitchen_timer', 'family_open_view'].sort());
    }
  } finally {
    if (previousFilter === undefined) delete process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY;
    else process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = previousFilter;
    if (previous === undefined) delete process.env.HOUSEHOLD_FAMILY_TOOLS;
    else process.env.HOUSEHOLD_FAMILY_TOOLS = previous;
  }
});

test('a covered voice turn speaks the source when all model content is on screen, and the next answer keeps its own voice', async () => {
  const sessionId = await startSession();
  const weather = { fetchedAt, observedAt, temperatureC: -1.4, condition: 'Nuageux' };
  const ambient = createFamilyAmbient.mock.results.at(-1).value;
  const first = '<show kind="text" title="Conditions locales">Informations de la station.</show>';
  const second = 'Il fait moins 1,4 degré Celsius et le ciel est nuageux. Mets ton manteau !';
  for (const [index, content] of [first, second, 'Je ne peux pas consulter la météo en ce moment.', ''].entries()) {
    jest.spyOn(ambient, 'weather').mockResolvedValueOnce(weather);
    const stream = (async function* () {
      for (const part of [content.slice(0, 12), content.slice(12)]) yield JSON.stringify({ message: { content: part }, done: false }) + '\n';
      yield '{"done":true}\n';
    })();
    executeForTest.mockResolvedValueOnce({ ok: true, stream, completion: Promise.resolve({}), metadata: {} });
    const response = await request(app).post(`${base}/${sessionId}/turns/text`)
      .send({ text: index ? 'Peux-tu me redire la météo, s’il te plaît ?' : 'Quelle météo fait-il dehors ?', channel: 'voice', stream: true }).expect(200);
    const events = response.text.trim().split('\n').map(line => JSON.parse(line));
    const done = events.find(row => row.type === 'done').data;
    const spoken = events.filter(row => row.type === 'delta').map(row => row.delta);
    expect(spoken.join('').trim()).toBe(done.reply.text);
    expect(events.findIndex(row => row.type === 'delta')).toBeLessThan(events.findIndex(row => row.type === 'say_end'));
    if (index === 1) expect(done.reply.text).toBe(second);
    else {
      expect(spoken).toHaveLength(1);
      expect(done.reply.text).toMatch(/moins 1,4 degré/i);
      expect(done.reply.text).toMatch(/nuageux/i);
      expect(done.reply.text).not.toMatch(/écran|impossible|ne peux/i);
    }
    if (index === 0) {
      expect(done.display).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Conditions locales' })]));
      expect(done.written.segments).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'display' })]));
    }
  }
});


test('selecting a prepared Family weather excerpt supplies facts for a paraphrase and its follow-up', async () => {
  const previous = process.env.HOUSEHOLD_FAMILY_TOOLS;
  const previousContext = process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT;
  process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT = 'true';
  process.env.HOUSEHOLD_FAMILY_TOOLS = 'source_read,web_search';
  try {
    const sessionId = await startSession();
    const ambient = createFamilyAmbient.mock.results.at(-1).value;
    const liveRead = jest.spyOn(ambient, 'weather').mockClear();
    const tomorrowRead = jest.spyOn(ambient, 'forecastTomorrow').mockClear();
    const dataReads = fetchData.mock.calls.length;
    const at = new Date().toISOString();
    fetchData.mockImplementationOnce(async (path, options) => {
      expect(path).toBe('/api/v1/livedata/ec-weather');
      expect(new URLSearchParams(options.query).get('prepared')).toBe('1');
      return { response: { ok: true }, body: { status: 'success', data: {
        preparedStatus: 'fresh', fetchedAt: at, current: { observedAt: at, temperatureC: 0, condition: 'Nuageux' },
        forecastIssuedAt: at, forecasts: [{ period: 'Demain', short: 'Pluie intermittente', precipitationChancePct: 80 }],
        privateFixture: 'excluded-from-bulletin'
      } } };
    });
    const history = [];
    for (const question of ['Je prends mon imperméable pour la sortie ?', 'Et demain ?', 'Explique-moi les marées.']) {
      const prompt = await voiceTurn(sessionId, question);
      const { messages, tools } = executeForTest.mock.calls.at(-1)[0];
      const [instructions, bulletin] = messages;
      expect(instructions.role).toBe('system');
      expect(bulletin.role).toBe('user');
      expect(bulletin.content).toContain('Core reference for the latest request only');
      expect(bulletin.content).toContain('"temperatureC":0');
      expect(bulletin.content).toContain('"short":"Pluie intermittente"');
      expect(messages.slice(2, -1)).toEqual(history);
      expect(messages.at(-1)).toEqual({ role: 'user', content: prompt });
      expect(prompt).toContain(question);
      for (const message of [instructions, ...messages.slice(2)]) {
        expect(message.content).not.toMatch(/"temperatureC":0|Pluie intermittente/);
      }
      for (const message of messages) {
        expect(message.content).not.toMatch(/excluded-from-bulletin|Answer this request directly|did not look up weather/);
      }
      expect(tools.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['source_read', 'web_search']));
      history.push({ role: 'user', content: question }, { role: 'assistant', content: 'Réponse synthétique.' });
    }
    expect(fetchData.mock.calls.slice(dataReads).filter(([path]) => path === '/api/v1/livedata/ec-weather')).toHaveLength(1);
    expect(liveRead).not.toHaveBeenCalled();
    expect(tomorrowRead).not.toHaveBeenCalled();
  } finally {
    if (previousContext === undefined) delete process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT;
    else process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT = previousContext;
    if (previous === undefined) delete process.env.HOUSEHOLD_FAMILY_TOOLS;
    else process.env.HOUSEHOLD_FAMILY_TOOLS = previous;
  }
});

test.each([false, true].flatMap(prepared => [
  { prepared, compound: false, questions: ['Y fait combien dehors ?', 'Et la météo que tu vois à l’écran ?'] },
  { prepared, compound: true, questions: ['Quel temps fait-il ici et de quelle heure date le relevé ?',
    'Puis, lis-moi celle affichée sur l’écran.'] }
]))('Family voice answers local weather and an on-screen follow-up (prepared=$prepared, compound=$compound)', async ({ prepared, compound, questions }) => {
  const savedTools = process.env.HOUSEHOLD_FAMILY_TOOLS;
  const savedContext = process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT;
  process.env.HOUSEHOLD_FAMILY_TOOLS = 'iss_passes,web_search,network_devices' + (prepared ? ',source_read' : '');
  process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT = String(prepared);
  const spies = [];
  try {
    const sessionId = await startSession();
    const ambient = createFamilyAmbient.mock.results.at(-1).value;
    const now = new Date();
    const reading = { fetchedAt: now.toISOString(), observedAt: new Date(+now - 47 * 60000).toISOString(),
      temperatureC: 14, condition: 'Nuageux' };
    const current = require('../../src/services/livingSourceWeather').projectWeather(reading, now);
    spies.push(jest.spyOn(ambient, 'weather').mockClear().mockResolvedValue(reading),
      jest.spyOn(ambient, 'peekWeather').mockClear().mockReturnValue(reading),
      jest.spyOn(ambient, 'preparedWeather').mockClear().mockResolvedValue({ current }));
    const screen = [{ contract: 'agentx.presentation/v1', id: 'synthetic', revision: 'v1', kind: 'text', status: 'visible',
      title: 'Météo — relevé de 47 minutes', text: 'Relevé synthétique' }];
    const clock = require('../../surfaces/household/family-clock').familyClock({ now: new Date(reading.observedAt) });
    const observationTime = clock.localTime.slice(0, 5).replace(':', ' h ');
    for (const [index, text] of questions.entries()) {
      const stream = (async function* () {
        const content = compound && index ? 'L’écran est allumé.' : 'Je ne peux pas consulter la météo en ce moment.';
        yield JSON.stringify({ message: { content }, done: false }) + '\n';
        yield '{"done":true}\n';
      })();
      const before = executeForTest.mock.calls.length;
      executeForTest.mockResolvedValueOnce({ ok: true, stream, completion: Promise.resolve({}), metadata: {} });
      const response = await request(app).post(`${base}/${sessionId}/turns/text`)
        .send({ text, screen, channel: 'voice', stream: true }).expect(200);
      const events = response.text.trim().split('\n').map(line => JSON.parse(line));
      const spoken = events.filter(row => row.type === 'delta').map(row => row.delta).join('').trim();
      expect(spoken).toMatch(/14 degrés Celsius/);
      expect(spoken).toMatch(/nuageux/i);
      expect(spoken).not.toMatch(/ne peux|99/);
      if (compound && !index) expect(spoken).toContain(observationTime);
      else expect(spoken).not.toContain(observationTime);
      expect(spoken).toBe(events.find(row => row.type === 'done').data.reply.text);
      expect(events.filter(row => row.type === 'say_end')).toHaveLength(1);
      expect(executeForTest.mock.calls).toHaveLength(before + 1);
      const { messages, tools } = executeForTest.mock.calls.at(-1)[0];
      expect(messages.at(-1).content).toContain(screen[0].title);
      const evidence = prepared ? messages[1] : messages.at(-1);
      expect(evidence.content).toContain('"temperatureC":14');
      expect(evidence.content).toContain(reading.observedAt);
      const names = tools.map(tool => tool.function.name);
      expect(names).not.toContain('web_search');
      expect(names).toEqual(expect.arrayContaining(['family_read_screen', 'iss_passes', 'network_devices']));
      expect(names.includes('source_read')).toBe(prepared);
      // The second turn carries a conflicting, untrusted browser label.
      screen[0].title = 'Météo — 99 degrés';
    }
    expect(ambient.preparedWeather).toHaveBeenCalledTimes(prepared ? 2 : 0);
    if (prepared) expect(ambient.weather).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (savedContext === undefined) delete process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT;
    else process.env.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT = savedContext;
    if (savedTools === undefined) delete process.env.HOUSEHOLD_FAMILY_TOOLS;
    else process.env.HOUSEHOLD_FAMILY_TOOLS = savedTools;
  }
});
