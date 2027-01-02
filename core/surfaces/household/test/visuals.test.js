'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { createVisuals, searchTerms, parseRoots } = require('../visuals');
const { createReplyChannels, storedDisplay, historyText, contract } = require('../reply-channels');

function mountBase() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'household-visuals-'));
  fs.mkdirSync(path.join(base, 'photos', 'Vacances 2024'), { recursive: true });
  fs.writeFileSync(path.join(base, 'photos', 'Vacances 2024', 'cabane.jpg'), 'jpeg-bytes');
  fs.writeFileSync(path.join(base, 'photos', 'notes.txt'), 'not an image');
  fs.writeFileSync(path.join(base, 'secret.jpg'), 'outside the root');
  return base;
}

const ENV = base => ({ SEARXNG_URL: 'http://searxng.example.test/', HOUSEHOLD_IMAGE_MOUNT_BASE: base,
  HOUSEHOLD_IMAGE_ROOTS_JSON: JSON.stringify({ photos: '/mnt/indexed/photos', media: '/mnt/indexed/media', other: '/x' }) });

function webFetch(results, calls = []) {
  return async url => { calls.push(new URL(url)); return { ok: true, json: async () => ({ results }) }; };
}

function dataFetch(files, calls = []) {
  return async (route, { query }) => {
    calls.push({ route, query: new URLSearchParams(query) });
    const search = new URLSearchParams(query).get('search');
    return { response: { ok: true }, body: { data: { files: files.filter(file => file.path.toLowerCase().includes(search.toLowerCase())) } } };
  };
}

test('ephemeral image lookup failures retain no query or provider error text in application logs', async () => {
  const logs = [];
  const visuals = createVisuals({ env: { SEARXNG_URL: 'http://search.example.test' },
    fetchImpl: async () => { throw new Error('SYNTHETIC_PRIVATE_LOOKUP_ERROR'); },
    logger: { warn: (...args) => logs.push(args) } });
  await visuals.present({ kind: 'image', source: 'web', body: 'SYNTHETIC_PRIVATE_IMAGE_QUERY' }, { ephemeral: true });
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].code, 'EPHEMERAL_LOOKUP_FAILED');
  assert.doesNotMatch(JSON.stringify(logs), /SYNTHETIC_PRIVATE/);
});

function response() {
  const chunks = [];
  const res = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  Object.assign(res, { statusCode: 200, headers: {}, headersSent: false,
    status(code) { this.statusCode = code; return this; },
    set(headers) { Object.assign(this.headers, headers); return this; },
    json(body) { this.body = body; this.end(); return this; } });
  res.text = () => Buffer.concat(chunks).toString();
  return res;
}

async function served(visuals, query, family) {
  const res = response();
  const finished = new Promise(resolve => res.on('finish', resolve));
  visuals.sendFile({ query }, res, { family });
  await finished;
  return res;
}

test('only configured, mounted sources are offered, and Famille follows its own list', () => {
  const base = mountBase();
  assert.deepEqual(parseRoots('{"photos":"/a/b/","media":"relative","x":"/y"}'), { photos: '/a/b' });
  assert.deepEqual(createVisuals({ env: ENV(base) }).sources(), ['web', 'photos'], 'media is configured but not mounted');
  assert.deepEqual(createVisuals({ env: { ...ENV(base), HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'photos' } }).sources({ family: true }), ['photos']);
  assert.deepEqual(createVisuals({ env: {} }).sources(), []);
});

test('a web image is an https result from SearXNG, with strict SafeSearch in Famille', async () => {
  const calls = [];
  const visuals = createVisuals({ env: { SEARXNG_URL: 'http://searxng.example.test' },
    fetchImpl: webFetch([{ img_src: 'http://insecure.example.test/a.jpg' }, { img_src: 'javascript:alert(1)' },
      { img_src: 'https://images.example.test/giraffe.jpg', url: 'https://zoo.example.test/giraffe', title: 'Girafe' }], calls) });
  const block = { kind: 'image', source: 'web', title: 'Une girafe', body: 'girafe' };
  const shown = await visuals.present(block, { family: true, language: 'fr' });
  assert.equal(shown, block, 'the display entry itself is resolved');
  assert.equal(block.status, 'found');
  assert.deepEqual(block.image, { url: 'https://images.example.test/giraffe.jpg', origin: 'https://zoo.example.test/giraffe',
    originTitle: 'Girafe', sourceLabel: 'Internet' });
  assert.equal(calls[0].searchParams.get('categories'), 'images');
  assert.equal(calls[0].searchParams.get('safesearch'), '2');
  await visuals.present({ kind: 'image', source: 'web', body: 'girafe' }, { family: false });
  assert.equal(calls[1].searchParams.get('safesearch'), '1');
});

test('only the selected image source receives a lookup on Family and Personal', async () => {
  const calls = [];
  const visuals = createVisuals({ env: { SEARXNG_URL: 'http://searxng.example.test' },
    fetchImpl: async url => { calls.push(url); throw new Error('offline'); } });
  for (const family of [true, false]) {
    for (const source of ['photos', 'media', '', 'unavailable']) {
      const block = await visuals.present({ kind: 'image', source, body: 'cabane' }, { family });
      assert.equal(block.status, 'missing');
      assert.equal(block.image, null);
    }
  }
  assert.equal(calls.length, 0);
  const offline = await visuals.present({ kind: 'image', source: 'web', body: 'igloo' });
  assert.equal(calls.length, 1);
  assert.equal(offline.status, 'missing');
  const text = { kind: 'list', body: 'a' };
  assert.equal(await visuals.present(text), text, 'other blocks pass through untouched');
});

test('a Family web block selects an exact reviewed label and keeps the visible credit without image search', async () => {
  const entry = { names: ['Vénus', 'Venus'], url: 'https://images.example.test/venus.jpg',
    origin: 'https://science.example.test/venus', credit: 'Observatoire de test' };
  const env = { HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web', HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([entry]) };
  const calls = [];
  const visuals = createVisuals({ env, fetchImpl: webFetch([], calls) });
  assert.deepEqual(visuals.sources({ family: true }), ['web']);
  assert.deepEqual(visuals.sources({ family: false }), []);
  const channels = createReplyChannels();
  channels.push('<show kind="image" source="web" title="Vénus">VÉNUS</show>');
  const [block] = channels.end().display;
  await visuals.present(block, { family: true });
  const expected = { url: entry.url, origin: entry.origin, originTitle: entry.credit, sourceLabel: 'Internet' };
  assert.equal(block.status, 'found');
  assert.deepEqual(storedDisplay([block])[0].image, expected);
  assert.equal((await visuals.present({ kind: 'image', source: 'web', body: 'Vénus vue de la maison' }, { family: true })).status, 'missing');
  env.SEARXNG_URL = 'http://search.example.test';
  assert.deepEqual((await visuals.present({ kind: 'image', source: 'web', body: 'Venus' }, { family: true })).image, expected);
  // A Family web block cannot fall back to private photos when its web grant is disabled.
  const base = mountBase(), privateReads = [];
  try {
    const restricted = createVisuals({ env: { ...ENV(base), ...env, HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'photos' },
      fetchImpl: webFetch([], calls), dataFetch: dataFetch([], privateReads) });
    assert.deepEqual(restricted.sources({ family: true }), ['photos']);
    assert.equal((await restricted.present({ kind: 'image', source: 'web', body: 'Venus' }, { family: true })).status, 'missing');
    assert.deepEqual(privateReads, []);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
  assert.deepEqual(calls, []);
});

test('a reviewed Family web photo can carry a separate caption after its selected label', async () => {
  const entry = { names: ['Comète', 'Comet'], url: 'https://images.example.test/comet.png',
    origin: 'https://science.example.test/comet', credit: 'Synthetic Observatory' };
  const env = { HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web', SEARXNG_URL: 'https://search.example.test',
    HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([entry]) };
  const calls = [], visuals = createVisuals({ env, fetchImpl: webFetch([], calls) });
  const show = async (title, body) => {
    const channels = createReplyChannels();
    channels.push(`<show kind="image" source="web" title="${title}">${body}</show>`);
    return visuals.present(channels.end().display[0], { family: true, language: 'fr' });
  };
  const found = await show('La Comète', 'Comète, photo de la surface');
  assert.equal(found.status, 'found');
  assert.equal(found.image.url, entry.url);
  assert.equal(found.image.originTitle, entry.credit);
  assert.equal((await show('The Comet', 'Comet, photograph of its tail')).status, 'found');
  for (const [title, body] of [
    ['Comet', 'An unrelated description'], ['Other', 'Comet, photo de la surface'],
    ['Comet', 'Comet; another request'], ['Comet', 'Unreviewed, photo de la surface'],
    ['Private', 'Private, photo de la surface'], ['Comet', 'Comet, Other']
  ]) assert.equal((await show(title, body)).status, 'missing');
  const duplicate = { ...entry, names: ['Comet, photo de la surface'], url: 'https://images.example.test/other.png' };
  env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON = JSON.stringify([entry, duplicate, duplicate]);
  assert.equal((await show('The Comet', 'Comet, photo de la surface')).status, 'missing');
  env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON = JSON.stringify([entry, { ...duplicate, names: ['The Comet'] }]);
  assert.equal((await show('The Comet', 'Comet, photo de la surface')).status, 'missing');
  assert.deepEqual(calls, []);
});

test('an explicit public catalogue selection confirms the subject of a model-proposed web photo', async () => {
  const entry = { names: ['Nebula', 'Nébuleuse'], url: 'https://images.example.test/nebula.jpg',
    origin: 'https://science.example.test/nebula', credit: 'Synthetic survey' };
  const env = { HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web', SEARXNG_URL: 'https://search.example.test',
    HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([entry]) };
  const calls = [], visuals = createVisuals({ env, fetchImpl: webFetch([], calls) });
  const present = (requestText, title = 'La Nébuleuse', body = 'Nébuleuse lumineuse vue de loin') =>
    visuals.present({ kind: 'image', source: 'web', title, body }, { family: true, language: 'fr', requestText });
  const selected = 'Montre-moi la photographie de la Nébuleuse du catalogue Web public. Utilise uniquement la source Web.';
  assert.match(visuals.publicWebHint(selected), /source="web" title="nebuleuse">nebuleuse<\/show>/);
  assert.doesNotMatch(visuals.publicWebHint(selected), /example\.test|Synthetic survey/);
  assert.equal((await present(selected)).image?.url, entry.url);
  assert.equal((await present('Show me the public web photo of the Nebula.', 'The Nebula', 'Nebula wide field')).image?.url, entry.url);
  for (const request of ['Explique la Nébuleuse.', 'Montre-moi la photo de la Nébuleuse de mon album.',
    'Montre-moi la photo Web de la Nébuleuse et du Soleil.', 'Ne montre pas la photo Web de la Nébuleuse.',
    'Montre-moi la photo Web de la Nébuleuse. Puis montre mon album.']) {
    assert.equal((await present(request)).status, 'missing');
    assert.equal(visuals.publicWebHint(request), '');
  }
  assert.equal((await present(selected, 'Another subject')).status, 'missing');
  assert.equal((await present(selected, 'La Nébuleuse', 'Unrelated subject')).status, 'missing');
  env.HOUSEHOLD_IMAGE_FAMILY_SOURCES = 'photos';
  assert.equal(visuals.publicWebHint(selected), '');
  assert.equal((await present(selected)).status, 'missing');
  assert.deepEqual(calls, []);
});

test('unusable or ambiguous catalogue entries cannot supply a reviewed picture', () => {
  const entry = { names: ['Lune'], url: 'https://images.example.test/moon.png',
    origin: 'https://science.example.test/moon', credit: 'Observatoire' };
  for (const value of ['{', '{}', JSON.stringify([entry, { ...entry, url: 'https://images.example.test/other.png' }]),
    ...[{ url: 'javascript:alert(1)' }, { origin: 'http://source.test/moon' }, { url: 'https://127.0.0.1/moon' },
      { url: 'https://name:secret@images.example.test/moon.png' }, { origin: 'https://host.local/moon' },
      { names: [] }, { credit: ' ' }].map(changes => JSON.stringify([{ ...entry, ...changes }]))]) {
    const visuals = createVisuals({ env: { HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: value } });
    assert.deepEqual(visuals.sources({ family: true }), []);
  }
});

test('the configured Family catalogue restricts external web queries to a canonical animal name', async () => {
  const env = { SEARXNG_URL: 'http://search.example.test', HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web',
    HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([{ names: ['Moon'], url: 'https://images.example.test/moon.png',
      origin: 'https://science.example.test/moon', credit: 'Observatoire' }]) };
  const calls = [], visuals = createVisuals({ env, fetchImpl: webFetch([{ img_src: 'https://images.example.test/animal.jpg' }], calls) });
  const show = (body, family) => visuals.present({ kind: 'image', source: 'web', body }, { family, language: 'fr' });
  for (const query of ['mon amie Camille', 'Le renard de Camille', 'Moon; private', 'https://private.example.test']) {
    assert.equal((await show(query, true)).status, 'missing');
  }
  assert.equal((await show('FOX', true)).status, 'found');
  assert.deepEqual(calls.map(url => [url.searchParams.get('q'), url.searchParams.get('safesearch')]), [['animal un renard', '2']]);
  assert.equal((await show('observatoire en montagne', false)).status, 'found');
  assert.equal(calls[1].searchParams.get('q'), 'observatoire en montagne');
  env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON = '{';
  assert.equal((await show('private malformed-catalogue test', true)).status, 'missing');
  assert.equal(calls.length, 2);
  delete env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON;
  assert.equal((await show('montagne et rivière', true)).status, 'found');
  assert.equal(calls[2].searchParams.get('q'), 'montagne et rivière');
});

test('the headset gets a web picture through Core only once Core showed it, and only as a picture', async () => {
  const PNG = Buffer.from('89504e470d0a1a0a00', 'hex'), fetched = [];
  let bytes = PNG;
  const visuals = createVisuals({ env: { SEARXNG_URL: 'http://searxng.example.test' }, lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async url => {
      if (String(url).startsWith('http://searxng')) return { ok: true, json: async () => ({ results: [{ img_src: 'https://images.example.test/castor.png' }] }) };
      fetched.push(String(url)); return new Response(bytes, { headers: { 'Content-Type': 'text/html' } });
    } });
  const ask = async url => { const res = response(); await visuals.sendWeb({ query: { url } }, res); return res; };
  assert.equal((await ask('https://images.example.test/castor.png')).statusCode, 404, 'not shown yet');
  await visuals.present({ kind: 'image', source: 'web', body: 'castor' }, { family: true });
  assert.equal((await ask('https://images.example.test/castor.png')).statusCode, 404, 'shown to the family, not here');
  await visuals.present({ kind: 'image', source: 'web', body: 'castor' });
  const res = await ask('https://images.example.test/castor.png');
  assert.equal(res.statusCode, 200); assert.equal(res.headers['Content-Type'], 'image/png', 'its bytes decide, not what the site says');
  assert.match(res.headers['Content-Security-Policy'], /sandbox/);
  for (const url of ['https://images.example.test/other.png', 'https://192.168.50.10/a.png', ['https://images.example.test/castor.png'], undefined])
    assert.equal((await ask(url)).statusCode, 404);
  bytes = Buffer.from('<html>');
  assert.equal((await ask('https://images.example.test/castor.png')).statusCode, 404, 'a page is not a picture');
  assert.equal(fetched.length, 2);
});

test('a household photo is found by name under its root and served only from the mount', async () => {
  const base = mountBase(), calls = [];
  const visuals = createVisuals({ env: ENV(base), dataFetch: dataFetch([
    { path: '/mnt/indexed/photos/Vacances 2024/cabane.mov' },
    { path: '/mnt/indexed/elsewhere/cabane.jpg' },
    { path: '/mnt/indexed/photos/../secret-cabane.jpg' },
    { path: '/mnt/indexed/photos/Vacances 2024/cabane.jpg' }
  ], calls) });
  const block = { kind: 'image', source: 'photos', title: 'La cabane', body: 'notre cabane dans l’arbre' };
  await visuals.present(block, { family: true });
  assert.equal(block.status, 'found');
  assert.equal(block.image.url, '/api/voice-personas/family/visuals/file?source=photos&path=Vacances+2024%2Fcabane.jpg');
  assert.equal(block.image.sourceLabel, 'Family photos');
  assert.equal(calls[0].route, '/api/v1/storage/files/browse');
  assert.equal(calls[0].query.get('root'), '/mnt/indexed/photos');
  assert.equal(calls[0].query.get('includeDirname'), 'true');
  assert.equal(calls[0].query.get('extensions'), 'jpg,jpeg,png,gif,webp');
  assert.deepEqual(calls.map(call => call.query.get('search')), ['notre cabane dans l’arbre', 'cabane']);

  const ok = await served(visuals, { source: 'photos', path: 'Vacances 2024/cabane.jpg' }, true);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['Content-Type'], 'image/jpeg');
  assert.equal(ok.text(), 'jpeg-bytes');
  for (const query of [{ source: 'photos', path: '../secret.jpg' }, { source: 'photos', path: 'notes.txt' },
    { source: 'photos', path: '/etc/passwd.jpg' }, { source: 'media', path: 'x.jpg' }, { source: 'web', path: 'x.jpg' }]) {
    assert.equal((await served(visuals, query, false)).statusCode, 404, JSON.stringify(query));
  }
  const familyOff = createVisuals({ env: { ...ENV(base), HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web' } });
  assert.equal((await served(familyOff, { source: 'photos', path: 'Vacances 2024/cabane.jpg' }, true)).statusCode, 404);
  assert.equal((await served(familyOff, { source: 'photos', path: 'Vacances 2024/cabane.jpg' }, false)).statusCode, 200);
});

test('a photo with a camera filename is found by its album folder', async () => {
  const base = mountBase();
  fs.mkdirSync(path.join(base, 'photos', 'Camping Riviere'), { recursive: true });
  fs.writeFileSync(path.join(base, 'photos', 'Camping Riviere', 'icon.gif'), 'gif-bytes');
  fs.writeFileSync(path.join(base, 'photos', 'Camping Riviere', 'IMG_0001.jpg'), 'jpeg-bytes');
  const calls = [];
  const visuals = createVisuals({ env: ENV(base), dataFetch: dataFetch([
    { path: '/mnt/indexed/photos/Camping Riviere/icon.gif', size: 10000 },
    { path: '/mnt/indexed/photos/Camping Riviere/IMG_0001.jpg', size: 350000 }
  ], calls) });
  const block = { kind: 'image', source: 'photos', body: 'Camping Riviere' };
  await visuals.present(block, { family: true });
  assert.equal(block.status, 'found');
  assert.equal(block.image.url,
    '/api/voice-personas/family/visuals/file?source=photos&path=Camping+Riviere%2FIMG_0001.jpg');
  assert.deepEqual(calls.map(call => call.query.get('search')), ['Camping Riviere']);
  assert.equal(calls[0].query.get('includeDirname'), 'true');
  const image = await served(visuals, { source: 'photos', path: 'Camping Riviere/IMG_0001.jpg' }, true);
  assert.equal(image.statusCode, 200);
});

test('search terms try the phrase, then its longest words', () => {
  assert.deepEqual(searchTerms('La cabane de papa'), ['La cabane de papa', 'cabane', 'papa']);
  assert.deepEqual(searchTerms(''), []);
});

test('an image block carries its source through the reply and into history', () => {
  const shown = [];
  const channels = createReplyChannels({ onShow: block => shown.push(block) });
  channels.push('Regarde! <show kind="image" source="WEB" title="Girafe">girafe au zoo</show> Elle est grande.');
  const { say, display } = channels.end();
  assert.equal(say, 'Regarde! Elle est grande.');
  assert.deepEqual(shown[0], { id: 'b1', kind: 'image', title: 'Girafe', body: 'girafe au zoo', source: 'web' });
  display[0].status = 'found';
  display[0].image = { url: 'https://images.example.test/g.jpg', origin: '', originTitle: '', sourceLabel: 'Internet' };
  const stored = storedDisplay(display);
  assert.equal(stored[0].image.url, 'https://images.example.test/g.jpg');
  assert.match(historyText(say, stored), /<show kind="image" source="web" title="Girafe">\ngirafe au zoo\n<\/show>$/);
  assert.match(historyText(say, [{ ...stored[0], status: 'missing' }]), /No image was found/);
});

test('the contract offers pictures only when a source is available', () => {
  assert.doesNotMatch(contract(), /kind="image"/);
  const choices = contract({ family: true, imageSources: ['web', 'photos'] });
  assert.match(choices, /kind="image" source="web"/);
  assert.match(choices, /Choose one source from web, photos/);
  assert.doesNotMatch(choices, /source="web\|photos"|\bmedia\b/);
  assert.match(contract({ imageSources: ['web'] }), /Never write a URL or a path/);
  assert.doesNotMatch(contract({ imageSources: ['web'] }), /by file or folder|for a file or folder/);
  assert.doesNotMatch(contract({ family: true, imageSources: ['photos'] }), /public web picture/);
});

test('a generated picture cited by the harness is relayed from the gateway media route only', async () => {
  const env = { OPENCLAW_GATEWAY_URL: 'ws://gateway.example.test:18789', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' };
  const ref = '/home/example/.openclaw/media/tool-image-generation/mind.png';
  const calls = [];
  const visuals = createVisuals({ env, fetchImpl: async (url, options) => {
    calls.push({ url: new URL(url), options });
    return new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } });
  } });
  const block = { kind: 'image', source: 'generated', body: 'mind.png', ref };
  await visuals.present(block, { family: false });
  assert.equal(block.status, 'found');
  assert.equal(block.ref, undefined, 'the harness path is not stored beside the display entry');
  assert.equal(block.image.sourceLabel, 'Generated image');
  assert.equal(block.image.url, '/api/voice-personas/private/visuals/generated?path=' + encodeURIComponent(ref).replace(/%20/g, '+'));

  const res = response();
  await visuals.sendGenerated({ query: { path: ref } }, res, { family: false });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'image/png');
  assert.equal(res.text(), 'png-bytes');
  assert.equal(calls[0].url.href, 'http://gateway.example.test:18789/api/nestor/media?path=' + encodeURIComponent(ref));
  assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-token');

  for (const bad of ['/etc/passwd.png', '/home/example/.openclaw/media/../secret.png', 'relative/media/a.png', '/home/example/.openclaw/media/voice.mp3']) {
    const refused = response();
    await visuals.sendGenerated({ query: { path: bad } }, refused, { family: false });
    assert.equal(refused.statusCode, 404, bad);
  }
  assert.equal(calls.length, 1, 'refused paths never reach the gateway');

  const html = createVisuals({ env, fetchImpl: async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }) });
  const notImage = response();
  await html.sendGenerated({ query: { path: ref } }, notImage, { family: false });
  assert.equal(notImage.statusCode, 404);

  const familyOff = createVisuals({ env: { ...env, HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web' } });
  const familyBlock = { kind: 'image', source: 'generated', body: 'mind.png', ref };
  await familyOff.present(familyBlock, { family: true });
  assert.equal(familyBlock.status, 'missing');
  const noGateway = { kind: 'image', source: 'generated', body: 'mind.png', ref };
  await createVisuals({ env: {} }).present(noGateway);
  assert.equal(noGateway.status, 'missing');
});
