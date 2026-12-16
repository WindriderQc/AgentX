'use strict';

// Run with Node and Playwright on NODE_PATH. This exercises the mounted Lab router
// with disposable local archives, no database, live Core services or model calls.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { PNG } = require('pngjs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const { createRouter } = require('../../routes/image-lab');

const base = '/images/labo/';
const media = base + 'lab-resources/';
const injection = '<img src=x onerror=alert(1)>';
const sample = { id: 'warm-01', title: 'Ochre', src: media + 'warm.png', original: media + 'warm.png',
  seed: 0, seconds: 1.25, model: 'Synthetic', receipt: media + 'receipt.json', width: 320, height: 192,
  note: 'First trial', graph: media + 'graph.json' };
const snapshot = { publishedAtUtc: '2024-01-01T12:00:00Z', groups: [
  { id: 'colour', title: 'Colour study', brief: 'Explore a muted palette.', defaultPair: [0, 2],
    items: [sample, { title: injection, src: 'https://example.invalid/external.png', original: media + '%2e%2e/bad.png',
      receipt: 'javascript:alert(1)' }, { title: 'Sage', src: media + 'missing.png', original: media + 'cool.png' }],
    reference: { ...sample, title: 'Borrowed title' } },
  { id: 'solo', title: 'Single trial', items: [{ title: 'Absent', src: media + 'missing.png' }], defaultPair: [0, 0] },
  { id: 'empty', title: injection, items: [null], evidence: base + '../unsafe.json' }
] };

async function blindJourney(page, { hashes, width, mobile }) {
  const start = page.locator('#blind-start'), chooseA = page.locator('[data-vote="A"]');
  await start.press('Enter');
  await page.waitForSelector('#blind-content');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'blind-title');
  assert.equal(await page.isVisible('#lab-browser'), false);
  assert.equal(await page.locator('a:visible, img:visible').count(), 0);
  const contents = await page.locator('#blind-review').innerHTML();
  assert.doesNotMatch(contents, /warm-01|Ochre|Sage|Colour study|warm.png|cool.png|First trial|Synthetic|receipt.json|graph.json|1.25|1,25|status_unavailable/);
  assert.equal(contents.includes(hashes.warm), false);
  assert.equal(await page.locator('#blind-pair canvas').count(), 2);
  const colours = await page.locator('#blind-pair canvas').evaluateAll(nodes => nodes.map(el => {
    if (el.width !== 320 || el.height !== 192) throw new Error('Image dimensions have changed');
    return el.getContext('2d').getImageData(0, 0, 1, 1).data[0];
  }));
  assert.deepEqual(colours, mobile ? [100, 216] : [216, 100]);
  assert.equal(await chooseA.isDisabled(), true);
  await page.fill('#observation-A', 'A bright corner');
  await page.fill('#observation-B', '   ');
  assert.equal(await chooseA.isDisabled(), true);
  await page.fill('#observation-B', 'Two subjects missing');
  assert.equal(await chooseA.isEnabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  if (process.env.IMAGE_LAB_SCREENSHOTS) {
    await page.screenshot({ path: path.join(process.env.IMAGE_LAB_SCREENSHOTS, 'blind-' + width + '.png'), fullPage: true });
  }
  await page.selectOption('#blind-zoom', '2');
  const picture = page.locator('.review-picture').first();
  await picture.evaluate(el => { el.scrollLeft = 32; });
  await page.waitForFunction(() => document.querySelectorAll('.review-picture')[1].scrollLeft === 32);
  await page.selectOption('#blind-zoom', '0');
  assert.equal(await picture.evaluate(el => el.scrollLeft), 0);
  const choice = mobile ? 'reject-both' : 'A';
  await page.locator('[data-vote="' + choice + '"]').press('Enter');
  await page.waitForSelector('#blind-result');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'blind-verdict');
  assert.equal(await page.locator('#observation-A').isEditable(), false);
  assert.equal(await chooseA.isVisible(), false);
  assert.match(await page.locator('#blind-identities article').first().innerText(), mobile ? /Sage/ : /Ochre/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  await page.locator('[data-vote="B"]').dispatchEvent('click');
  const downloaded = page.waitForEvent('download');
  await page.click('#blind-export');
  const file = await downloaded;
  assert.equal(file.suggestedFilename(), 'image-lab-vote.json');
  const vote = JSON.parse(fs.readFileSync(await file.path(), 'utf8'));
  const warm = { itemId: 'warm-01', original: media + 'warm.png', sha256: hashes.warm,
    selection: 'A', verifiedAgainstCatalogue: true };
  const cool = { itemId: null, original: media + 'cool.png', sha256: hashes.cool,
    selection: 'B', verifiedAgainstCatalogue: false };
  assert.equal(new Date(vote.votedAt).toISOString(), vote.votedAt);
  assert.deepEqual(vote, { schema: 'agentx.image-lab-vote.v1', groupId: 'colour', votedAt: vote.votedAt,
    vote: choice, observations: { A: 'A bright corner', B: 'Two subjects missing' },
    candidates: mobile ? { A: cool, B: warm } : { A: warm, B: cool } });
  await page.click('#blind-close');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'blind-start');
  assert.equal(await page.locator('#blind-pair canvas').count(), 0);
  await start.click();
  await page.waitForSelector('#blind-content');
  assert.equal(await page.inputValue('#observation-A'), '');
  assert.equal(await page.isVisible('#blind-export'), false);
  assert.equal(await chooseA.isDisabled(), true);
  // A selection change invalidates the previous review.
  await page.locator('#next').dispatchEvent('click');
  assert.equal(await page.isVisible('#blind-review'), false);
  await page.click('#previous');
}

async function blindLinkJourney(page, origin, ready, mobile) {
  const url = fragment => origin + base + '?case=' + encodeURIComponent(fragment) + '#' + fragment;
  await page.goto(url('blind'));
  await page.waitForSelector('#blind-content');
  assert.equal(await page.locator('#group option, #pair article, #catalogues li').count(), 0);
  assert.equal(await page.locator('a:visible, img:visible').count(), 0);
  await page.fill('#observation-A', 'No lettering');
  await page.fill('#observation-B', 'No visible marks');
  const choice = mobile ? 'tie' : 'B';
  await page.click('[data-vote="' + choice + '"]');
  assert.match(await page.textContent('#blind-verdict'), mobile ? /Égalité/ : /B$/);
  await page.reload();
  await page.waitForSelector('#blind-content');
  assert.equal(await page.inputValue('#observation-A'), '');
  assert.equal(await page.isVisible('#blind-result'), false);
  await page.click('#blind-close');
  await ready();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.textContent('#group-title'), 'Colour study');
  for (const fragment of ['blind=2', 'blind=0', 'blind=999']) {
    await page.goto(url(fragment));
    await page.waitForFunction(() => /[Ss]elect|Choisissez|indisponible|unavailable/.test(document.querySelector('#blind-status').textContent));
    assert.equal(await page.isVisible('#lab-browser'), false);
    assert.equal(await page.isVisible('#blind-content'), false);
    assert.equal(await page.locator('#pair img, #group option').count(), 0);
  }
  await page.goto(url('blind=1'));
  await page.waitForSelector('#blind-content');
  await page.click('#blind-close');
  await ready();
  // A decode completing after exit must not overwrite a fresh pair.
  await page.evaluate(() => {
    const decode = window.createImageBitmap;
    window.createImageBitmap = async blob => {
      window.createImageBitmap = decode;
      const first = await decode(blob);
      await new Promise(resolve => { window.finishOldDecode = resolve; });
      window.oldDecodeFinished = true;
      return first;
    };
  });
  await page.click('#blind-start');
  await page.waitForFunction(() => window.finishOldDecode);
  await page.click('#blind-close');
  await page.click('#blind-start');
  await page.waitForSelector('#blind-content');
  await page.fill('#observation-A', 'New work');
  await page.evaluate(() => window.finishOldDecode());
  await page.waitForFunction(() => window.oldDecodeFinished);
  assert.equal(await page.inputValue('#observation-A'), 'New work');
  await page.click('#blind-close');
}

async function rejectedPairJourney(page, write, ready) {
  const broken = [
    [{ original: media + 'missing.png' }, /originaux/],
    [{ original: media + 'cool.png', sha256: 'a'.repeat(64) }, /empreinte/i],
    [{ original: media + 'duplicate.png' }, /même original/]
  ];
  for (const [second, reason] of broken) {
    write('api/lab.json', { groups: [{ id: 'trial', items: [sample, second] }] });
    await page.click('#reload'); await ready();
    await page.click('#blind-start');
    await page.waitForFunction(() => !document.querySelector('#blind-status').textContent.includes('Vérification'));
    assert.match(await page.textContent('#blind-status'), reason);
    assert.equal(await page.isVisible('#blind-content'), false);
    assert.equal(await page.isVisible('#blind-export'), false);
    await page.click('#blind-close');
  }
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-lab-browser-'));
  const write = (filename, value) => {
    const file = path.join(dir, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  let server, browser;
  const unexpected = [];
  try {
    const hashes = {};
    for (const [name, colour] of [['warm', 'd89354ff'], ['cool', '649c93ff']]) {
      const png = new PNG({ width: 320, height: 192 });
      png.data.fill(Buffer.from(colour, 'hex'));
      const bytes = PNG.sync.write(png);
      hashes[name] = createHash('sha256').update(bytes).digest('hex');
      write('lab-resources/' + name + '.png', bytes);
    }
    fs.copyFileSync(path.join(dir, 'lab-resources/warm.png'), path.join(dir, 'lab-resources/duplicate.png'));
    sample.sha256 = hashes.warm;
    write('api/lab.json', snapshot);
    for (const id of ['scenes', 'edit', 'finish16']) {
      const trial = { id: 'trial', title: 'Synthetic recipe', steps: 10 };
      write('lab-resources/ready/recipes/' + id + '.json', { id, schemaVersion: 1,
        records: id === 'finish16' ? [] : [trial], maxRuns: id === 'finish16' ? [{ ...trial, role: 'native' }] : [] });
    }
    const app = express();
    app.use('/images/labo', createRouter({ data: () => dir, lots: () => null, sources: () => ({
      hosts: () => [{ name: 'Desk', url: 'local' }], gpus: async () => new Map(),
      listActive: async () => ({ maintenance: true, workloads: [], inferences: [] })
    }) }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
    for (const width of [1440, 360]) {
      const mobile = width === 360;
      const page = await browser.newPage({ locale: mobile ? 'fr-CA' : 'en-CA', colorScheme: mobile ? 'dark' : 'light',
        viewport: { width, height: 900 } });
      page.setDefaultTimeout(5000);
      // Exercise each side of the random draw without a probabilistic assertion.
      await page.addInitScript(flip => {
        const random = crypto.getRandomValues.bind(crypto);
        crypto.getRandomValues = bytes => bytes.length === 1 ? bytes.fill(flip) : random(bytes);
      }, mobile ? 1 : 0);
      page.on('pageerror', error => unexpected.push(error.message));
      page.on('dialog', dialog => { unexpected.push(dialog.message()); dialog.dismiss(); });
      await page.route('**/*', route => {
        const request = route.request();
        if (request.method() === 'GET' && request.url().startsWith(origin + '/images/labo')) return route.continue();
        unexpected.push(request.method() + ' ' + request.url());
        return route.abort();
      });
      const ready = () => page.waitForSelector('#reload:enabled');
      await page.goto(origin + '/images/labo');
      await ready();
      assert.equal(page.url(), origin + base);
      assert.match(await page.textContent('#summary'), /3 · .* 4$/);
      assert.match(await page.textContent('#snapshot'), /2024/);
      assert.match(await page.textContent('#occupancy'), mobile ? /occupé ou bloqué/ : /busy or blocked/);
      assert.deepEqual(await page.locator('#pair h3').allTextContents(), ['Ochre', 'Sage']);
      await page.waitForFunction(() => [...document.querySelectorAll('#pair img')].every(img => img.naturalWidth === 320));
      assert.equal(await page.locator('#pair img').count(), 2);
      assert.equal(await page.locator('#pair img').last().getAttribute('src'), media + 'cool.png');
      assert.equal(await page.locator('#catalogues li').count(), 3);
      assert.match(await page.locator('#catalogues li').first().textContent(), mobile ? /10 étapes/ : /10 steps/);
      const first = page.locator('#pair article').first();
      assert.match(await first.locator('.facts').textContent(), mobile ? /Graine 0/ : /Seed 0/);
      assert.deepEqual(await first.locator('.links a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
        [media + 'warm.png', media + 'receipt.json', media + 'graph.json']);
      if (process.env.IMAGE_LAB_SCREENSHOTS) {
        await page.screenshot({ path: path.join(process.env.IMAGE_LAB_SCREENSHOTS, 'lab-' + width + '.png'), fullPage: true });
      }
      await blindLinkJourney(page, origin, ready, mobile);
      await blindJourney(page, { hashes, width, mobile });
      await first.locator('summary').click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await first.locator('select').selectOption('2');
      assert.deepEqual(await page.locator('#pair h3').allTextContents(), ['Sage', 'Ochre']);
      await first.locator('select').selectOption('3');
      assert.equal(await first.locator('h3').textContent(), mobile ? 'Image de départ' : 'Starting image');
      assert.equal(await first.locator('.facts').textContent(), '');
      assert.equal(await page.isDisabled('#blind-start'), true, 'A source reference cannot be judged');
      assert.match(await page.textContent('#blind-help'), /starting image|départ/);
      assert.equal(await first.locator('.note').textContent(), '');
      assert.equal(await first.locator('.links a').count(), 1);
      await first.locator('select').selectOption('1');
      assert.equal(await first.locator('h3').textContent(), injection);
      assert.equal(await first.locator('img, a').count(), 0);
      assert.equal(await page.isDisabled('#blind-start'), true, 'An invalid original path cannot be judged');
      await page.click('#next');
      await page.waitForSelector('#pair .picture p');
      assert.equal(await page.locator('#pair article').count(), 1);
      assert.equal(await page.isDisabled('#blind-start'), true, 'A lone result cannot be judged');
      assert.equal(await first.locator('select').isDisabled(), true);
      await page.click('#next');
      assert.equal(await page.textContent('#group-title'), injection);
      assert.equal(await page.locator('#pair article, #evidence a, #group-title img').count(), 0);
      assert.equal(await page.isDisabled('#next'), true);
      await page.click('#previous');
      await page.click('#reload');
      await ready();
      assert.equal(await page.textContent('#group-title'), 'Single trial');
      if (mobile) {
        await rejectedPairJourney(page, write, ready);
        fs.unlinkSync(path.join(dir, 'lab-resources/ready/recipes/edit.json'));
        write('api/lab.json', { groups: [] });
        await page.click('#reload');
        await ready();
        assert.match(await page.textContent('#summary'), /Aucun groupe/);
        assert.equal(await page.isVisible('#comparisons'), false);
        assert.match(await page.textContent('#catalogues'), /Retouches · Indisponible/);
        assert.equal(await page.locator('#catalogues li').count(), 2);
        fs.unlinkSync(path.join(dir, 'api/lab.json'));
        await page.click('#reload');
        await ready();
        assert.match(await page.textContent('#summary'), /Lecture des comparaisons impossible/);
        assert.match(await page.textContent('#occupancy'), /indisponible/);
        assert.equal(await page.locator('#catalogues li').count(), 2);
        await page.goto(origin + base + '?offline#blind');
        await page.waitForFunction(() => document.querySelector('#blind-status').textContent.includes('Impossible'));
        assert.equal(await page.isVisible('#lab-browser'), false);
        assert.equal(await page.isVisible('#blind-content'), false);
        assert.equal(await page.locator('#catalogues li').count(), 0);
      }
      await page.close();
    }
    assert.deepEqual(unexpected, []);
    console.log('Image Lab, blind links, vote and export passed in Chromium at 1440px and 360px, English and French, GET only.');
  } finally {
    await browser?.close();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
