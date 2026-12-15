'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const voicePath = path.resolve(__dirname, '../../public/js/chat/playground-voice.js');
const turnPath = path.resolve(__dirname, '../../public/js/chat/chat-voice-turn.js');
const messagingPath = path.resolve(__dirname, '../../public/js/chat/chat-messaging.js');
const appPath = path.resolve(__dirname, '../../src/app.js');
const pagePath = path.resolve(__dirname, '../../views/pages/chat.ejs');

function loadTurnModule() {
  const source = fs.readFileSync(turnPath, 'utf8').replace(/export function/g, 'function');
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${source}\nthis.api = { createVoiceTurn, voiceTurnDelta, voiceTurnDone };`, context);
  return context.api;
}

function fakeEnv() {
  const conversations = [];
  class Conversation {
    constructor(io, changed) { this.io = io; this.changed = changed; this.state = 'idle'; conversations.push(this); }
    async start(selection) { this.selection = selection; this.state = 'listening'; }
    stop() { this.state = 'paused'; }
    setLanguage(language) { this.selection = { ...this.selection, language }; }
    setInterruption(interruption) { this.selection = { ...this.selection, interruption }; }
  }
  const spoken = [];
  const env = {
    conversations, spoken,
    AgentXVoiceTransport: require('../../public/js/voice/voice-transport'),
    AgentXVoice: { Conversation, openAudio: async () => ({}) },
    NestorSpeech: { transcriptionLanguage: value => value, normalizeSpeechLanguage: value => ['fr', 'en'].includes(value) ? value : null },
    AgentXVoiceSettings: { read: () => ({ language: 'fr', voice: 'kokoro|ff_custom', interruption: false }) },
    AgentXSpeechLadder: { createSpeechLadder: () => ({ speak: async (request) => { spoken.push(request); return { bytes: true }; } }) },
    PersonaPresentation: {
      speechChoices: (persona, language, { selections }) => [selections[language], persona?.voice?.voices?.[language]].filter(Boolean)
    },
    FormData: class { constructor() { this.entries = []; } append(...args) { this.entries.push(args); } },
  };
  return env;
}

describe('Playground voice loop', () => {
  test('a spoken turn uses the Playground send path and the selected persona voice', async () => {
    const env = fakeEnv();
    const sent = [];
    const fetchImpl = async (url) => ({
      ok: true,
      json: async () => (url === '/api/voice-personas/catalog'
        ? { data: { personas: [{ id: 'coach', voice: { voices: { fr: 'kokoro|coach_fr' } } }] } }
        : {})
    });
    const { create } = require(voicePath);
    const controller = create({
      env, fetchImpl, personaId: () => 'coach',
      sendTurn: async (text, { onDelta }) => { sent.push(text); onDelta('Bonjour. '); return { text: 'Bonjour.' }; }
    });
    await controller.start();
    const [conversation] = env.conversations;
    expect(conversation.selection).toEqual({ language: 'fr', wakeWord: false, interruption: false });

    const deltas = [];
    const reply = await conversation.io.turn({}, 'Salut', new AbortController().signal, delta => deltas.push(delta));
    expect(sent).toEqual(['Salut']);
    expect(deltas).toEqual(['Bonjour. ']);
    expect(reply).toEqual({ text: 'Bonjour.' });

    await conversation.io.synthesize({ text: 'Bonjour.', language: 'fr' }, new AbortController().signal);
    expect(env.spoken[0].choices).toEqual(['kokoro|ff_custom', 'kokoro|coach_fr']);
  });

  test('automatic input language uses the saved voice of the actual reply and the common progressive decoder', async () => {
    const env = fakeEnv();
    env.AgentXVoiceSettings.read = () => ({ language: 'auto', selections: { fr: 'kokoro|french', en: 'kokoro|english' } });
    const controller = require(voicePath).create({ env, sendTurn: async () => ({}),
      fetchImpl: async () => ({ ok: true, json: async () => ({ personas: [] }) }) });
    const { io } = controller.conversation;
    expect(io.transcribeEarly).toBe(io.transcribe);
    await io.synthesize({ text: 'Hello.', language: 'en' }, new AbortController().signal);
    expect(env.spoken[0].choices).toEqual(['kokoro|english']);
  });

  test('interrupting speech stops only the pending spoken Playground request', async () => {
    const env = fakeEnv();
    let finish, stopped = 0;
    const reply = new Promise(resolve => { finish = resolve; });
    const controller = require(voicePath).create({ env, sendTurn: () => reply,
      stopTurn: () => { stopped++; finish({ text: 'Partial answer.' }); } });
    const io = controller.conversation.io;
    const active = io.turn({}, 'Hello', new AbortController().signal, () => {}, { turnId: 'voice-turn' });
    await io.interrupt();
    await active;
    expect(stopped).toBe(1);
    await io.interrupt(); // Speech can still be playing after the chat request completed.
    expect(stopped).toBe(1);
  });

  test('voice is not offered when the browser loop is missing', () => {
    const { create } = require(voicePath);
    expect(() => create({ env: {}, sendTurn: async () => ({}) })).toThrow('Voice is unavailable');
  });
});

describe('Playground voice keeps one pipeline on the page', () => {
  test('the voice button starts the loop alone; Diagnostic opens the workshop', async () => {
    const env = fakeEnv(), opened = [];
    const control = () => {
      const handlers = {};
      return { dataset: {}, hidden: true, setAttribute() {}, querySelector: () => ({}),
        addEventListener: (type, handler) => { handlers[type] = handler; }, click: () => handlers.click() };
    };
    const page = { ...env, isSecureContext: true, addEventListener() {},
      fetch: async () => ({ ok: true, json: async () => ({ personas: [] }) }),
      document: { hidden: false, addEventListener() {}, dispatchEvent() {} },
      CustomEvent: class { constructor(type, init) { Object.assign(this, { type }, init); } },
      AgentXVoiceWorkshop: { open: async (options) => { opened.push(options); return { dialog: { open: true, addEventListener() {} }, refresh() {} }; } } };
    page.window = page;
    vm.createContext(page);
    vm.runInContext(fs.readFileSync(voicePath, 'utf8'), page);
    const button = control(), flowButton = control();
    page.AgentXPlaygroundVoice.mount({ button, flowButton, status: {}, sendTurn: async () => ({}), stopTurn() {}, personaId: () => 'default_chat' });

    await button.click();
    expect(env.conversations[0].state).toBe('listening');
    expect(opened).toHaveLength(0);

    flowButton.click();
    await new Promise(resolve => setImmediate(resolve));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ scope: 'playground', docked: true });
  });
});

describe('Playground voice turn bridge', () => {
  function harness() {
    const elements = { messageInput: { value: 'typed draft' }, feedback: { textContent: '' } };
    const state = { sending: false, streamAbortController: null };
    return { elements, state };
  }

  test('sends the spoken text, forwards tokens and restores the typed draft', async () => {
    const api = loadTurnModule();
    const { elements, state } = harness();
    const seenInput = [];
    const helpers = {
      sendMessage: async () => {
        seenInput.push(elements.messageInput.value);
        elements.messageInput.value = '';
        api.voiceTurnDelta(state, 'Hel');
        api.voiceTurnDelta(state, 'lo');
        api.voiceTurnDone(state, 'Hello');
      }
    };
    const deltas = [];
    const turn = api.createVoiceTurn({ elements, state, helpers });
    const reply = await turn.send(' Bonjour ', { onDelta: delta => deltas.push(delta) });
    expect(seenInput).toEqual(['Bonjour']);
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(reply).toEqual({ text: 'Hello' });
    expect(elements.messageInput.value).toBe('typed draft');
    expect(state.voiceTurn).toBeNull();
  });

  test('a refused send reports the Playground feedback instead of a silent reply', async () => {
    const api = loadTurnModule();
    const { elements, state } = harness();
    const helpers = { sendMessage: async () => { elements.feedback.textContent = 'Select a model first.'; } };
    const turn = api.createVoiceTurn({ elements, state, helpers });
    await expect(turn.send('Bonjour')).rejects.toThrow('Select a model first.');
    expect(elements.messageInput.value).toBe('typed draft');
  });

  test('aborting the loop stops the active stream like the Stop button', async () => {
    const api = loadTurnModule();
    const { elements, state } = harness();
    const controller = new AbortController();
    state.streamAbortController = controller;
    api.createVoiceTurn({ elements, state, helpers: {} }).stop();
    expect(controller.signal.aborted).toBe(true);
    expect(state.streamStopRequestedController).toBe(controller);
  });
});

describe('Playground voice wiring', () => {
  test('the send path forwards streamed and complete replies', () => {
    const source = fs.readFileSync(messagingPath, 'utf8');
    expect(source).toContain('voiceTurnDelta(state, data.content)');
    expect(source.match(/voiceTurnDone\(state, /g)).toHaveLength(2);
  });

  test('the page loads the voice loop without letting the speech relay block the chat', () => {
    const app = fs.readFileSync(appPath, 'utf8');
    const page = fs.readFileSync(pagePath, 'utf8');
    expect(app).toContain("'/js/chat/playground-voice.js'");
    expect(app).toContain("'/js/chat/playground-avatar.js', '/js/chat/playground-voice.js'");
    expect(app).toContain('<script src="/api/voix/player.js" async></script>');
    expect(page).toContain('id="voiceBtn"');
    expect(page).toContain('id="voiceFlowBtn"');
  });
});

describe('Playground spoken source selection', () => {
  test('spoken turns disable RAG and web search unless explicitly enabled', () => {
    const source = fs.readFileSync(messagingPath, 'utf8');
    expect(source).toContain('...(state.voiceTurn && !state.voiceTurn.useChatSources ? { useRag: false, enableWebSearch: false } : {})');
  });

  test('an agent selection is refused before anything is sent', async () => {
    const api = loadTurnModule();
    let sent = 0;
    const elements = { messageInput: { value: '' }, feedback: { textContent: '' } };
    const turn = api.createVoiceTurn({ elements, state: {}, helpers: { sendMessage: async () => { sent += 1; } }, usesAgent: () => true });
    await expect(turn.send('Bonjour')).rejects.toThrow('enable chat sources');
    expect(sent).toBe(0);
  });
});

test('an explicit voice source choice keeps the chat controls and the voice turn identity', async () => {
  const api = loadTurnModule();
  const state = {};
  const elements = { messageInput: { value: '' }, feedback: { textContent: '' } };
  const turn = api.createVoiceTurn({ elements, state, usesAgent: () => true, useChatSources: () => true, helpers: {
    sendMessage: async () => {
      expect(state.voiceTurn).toMatchObject({ id: 'spoken-29', useChatSources: true });
      api.voiceTurnDone(state, 'Welcome');
    }
  } });
  await expect(turn.send('Hello', { turnId: 'spoken-29' })).resolves.toEqual({text:'Welcome'});
});

test('attaches late playback observations to the same spoken turn as its request', async () => {
  const env = fakeEnv();
  const events = [];
  env.document = { dispatchEvent: event => events.push(event.detail) };
  env.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init.detail; } };
  env.AgentXVoiceTimeline = require('../../public/js/voice/voice-timeline.js');
  const sendTurn = jest.fn(async () => ({ text: 'Reply' }));
  const { create } = require(voicePath);
  const ui = create({ env, sendTurn });
  const io = ui.conversation.io;
  await io.turn({}, 'Hello', new AbortController().signal, () => {}, {turnId:'spoken-A'});
  await io.turn({}, 'Next', new AbortController().signal, () => {}, {turnId:'spoken-B'});
  await io.timings({}, 'spoken-A', { silenceMs:600, firstSignalOutput:900, sttServer:20 });
  expect(sendTurn.mock.calls[0][1]).toMatchObject({turnId:'spoken-A',requestedVoice:{voiceLanguage:'fr'}});
  expect(events.at(-1)).toMatchObject({turnId:'spoken-A',channel:'voice',metrics:{firstSignalMs:1500,sttMs:20}});
  await io.timings({}, 'spoken-B', { silenceMs:800, interrupted:true, playbackOutcome:'interrupted' });
  expect(events.at(-1).metrics.firstSignalMs).toBeUndefined();
  expect(events.at(-1).playbackOutcome).toBe('interrupted');
});

test('a handoff cancels a pending microphone start and releases the current Playground before another profile opens', async () => {
  const env = fakeEnv(), handlers = {};
  let unblock;
  const pending = new Promise(resolve => { unblock = resolve; });
  const page = { ...env, isSecureContext:true, addEventListener() {}, fetch:()=>pending,
    CustomEvent: class { constructor(type,init) { Object.assign(this,{type},init); } },
    document: { hidden:false, addEventListener(type,cb){handlers[type]=cb;}, dispatchEvent(){} } };
  page.window=page;
  vm.createContext(page); vm.runInContext(fs.readFileSync(voicePath,'utf8'),page);
  const button={dataset:{},setAttribute(){},querySelector:()=>({}),addEventListener(){}}, sendTurn=jest.fn();
  const controller=page.AgentXPlaygroundVoice.mount({button,sendTurn});
  const handoff=handlers['agentx:playground-audio-handoff'];
  const starting=controller.start();
  handoff();
  unblock({ok:true,json:async()=>({personas:[]})});
  await starting;
  expect(controller.conversation.state).toBe('paused');
  await controller.start();
  expect(controller.conversation.state).toBe('listening');
  handoff();
  expect(controller.conversation.state).toBe('paused');
  expect(sendTurn).not.toHaveBeenCalled();
});
