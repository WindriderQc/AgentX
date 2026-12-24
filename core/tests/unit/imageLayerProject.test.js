'use strict';
const { Blob } = require('node:buffer');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const { PNG } = require('pngjs');
const sharp = require('sharp');
const engine = require('../../public/js/image-text-project');

function png(width, height, alpha = 255) {
  const data = Buffer.alloc(width * height * 4, 255);
  data[3] = alpha;
  return PNG.sync.write({ width, height, data });
}
const original = png(60, 40);
const logo = png(8, 4, 0);
const source = (bytes, width, height, operationId, mime = 'image/png') => ({
  operationId, width, height, sha256: createHash('sha256').update(bytes).digest('hex'),
  dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64')
});
const layer = (id, fields = {}) => ({
  id, name: 'Écusson 💡', x: .5, y: .25, width: .2, rotation: 0, visible: true, locked: false,
  source: source(logo, 8, 4, 'library:version-2'), ...fields
});
const project = (layers = [layer('crest')]) => ({
  ...engine.create(source(original, 60, 40, 'offline')),
  schema: engine.LAYER_SCHEMA, layers
});

describe('Portable image layers', () => {
  test('round-trips two independent placements without altering v1 projects or the original PNG', async () => {
    const old = engine.create(source(original, 60, 40, 'offline'));
    const loaded = await engine.sourceFromFile(new Blob([logo], { type: 'image/png' }), 'library:version-2');
    expect(loaded).toEqual(layer('crest').source);
    expect(PNG.sync.read(Buffer.from(loaded.dataUrl.split(',')[1], 'base64')).data[3]).toBe(0);
    const input = { ...old, schema: engine.LAYER_SCHEMA, layers: [
      layer('first', { source: loaded, locked: true }), layer('copy', { source: loaded, x: .75, rotation: -90 })
    ] };
    const reopened = engine.parse(engine.stringify(input));
    expect(reopened).toEqual(input);
    expect(await engine.verifySource(reopened)).toMatchObject({ sha256: old.source.sha256 });
    reopened.layers[1].source.sha256 = 'f'.repeat(64);
    expect(reopened.layers[0].source.sha256).toBe(loaded.sha256);
    expect(engine.parse(engine.stringify(old))).toEqual(old);
    expect(old).not.toHaveProperty('layers');
    expect(() => engine.validate({ ...input, schema: engine.SCHEMA })).toThrow();
  });

  test.each(['jpeg', 'png'])('keeps %s with orientation 6 intact and uses display dimensions', async format => {
    const bytes = await sharp(logo).withMetadata({ orientation: 6 })[format]().toBuffer();
    const type = 'image/' + format;
    const photo = await engine.sourceFromFile(new Blob([bytes], { type }), 'local');
    expect(photo).toEqual(source(bytes, 4, 8, 'local', type));
    const input = project([layer('photo', { source: photo })]);
    expect(engine.layerBox(input, input.layers[0])).toEqual({ x: 30, y: 10, width: 12, height: 24 });
    await expect(engine.verifySource(input)).resolves.toMatchObject({ sha256: input.source.sha256 });
  });

  test('reads even a larger file without SubtleCrypto, Buffer or typed array base64 support', async () => {
    const browser = { window: { btoa: data => Buffer.from(data, 'binary').toString('base64') } };
    vm.runInNewContext('Uint8Array.prototype.toBase64 = undefined;\n' +
      fs.readFileSync(require.resolve('../../public/js/image-text-project'), 'utf8'), browser);
    const bytes = PNG.sync.write({ width: 128, height: 128, data: Buffer.alloc(128 * 128 * 4, 255) }, { deflateLevel: 0 });
    expect(bytes.length).toBeGreaterThan(24576);
    const loaded = await browser.window.ImageTextProject.sourceFromFile(new Blob([bytes], { type: 'image/png' }), 'file');
    expect(loaded).toEqual(source(bytes, 128, 128, 'file'));
  });

  test('checks hidden and locked originals before opening, including geometry and hashes', async () => {
    const input = project([layer('first'), layer('last', { visible: false, locked: true })]);
    input.layers[1].source.width++;
    await expect(engine.verifySource(input)).rejects.toThrow('dimensions');
    input.layers[1].source.width--;
    input.layers[1].source.sha256 = '0'.repeat(64);
    await expect(engine.verifySource(input)).rejects.toThrow('SHA-256');
  });

  test('rejects changed data URLs on a previously validated object', () => {
    const input = engine.validate(project());
    input.layers[0].source.dataUrl = 'data:image/svg+xml;base64,PHN2Zy8+';
    expect(() => engine.svg(input)).toThrow('embedded PNG or JPEG');
  });

  test.each([
    ['position', { x: Infinity }], ['outside', { y: -1 }], ['zero width', { width: 0 }],
    ['width', { width: 3 }], ['rotation', { rotation: 181 }], ['visibility', { visible: 1 }],
    ['locked', { locked: 'false' }], ['empty name', { name: '  ' }], ['control', { name: 'a\nb' }],
    ['long name', { name: '💡'.repeat(129) }], ['unknown key', { src: 'https://example.test' }],
    ['id', { id: '" onload="unsafe' }], ['invalid source', { source: null }]
  ])('rejects a malformed layer (%s)', (_name, fields) => {
    expect(() => engine.validate(project([layer('crest', fields)]))).toThrow();
  });

  test('rejects duplicate keys, missing fields and external content even on hidden layers', () => {
    expect(() => engine.validate(project([layer('x'), layer('x')]))).toThrow('unique');
    const input = project();
    const entry = input.layers[0];
    entry.visible = false;
    entry.source.dataUrl = 'https://example.test/unused.png';
    expect(() => engine.validate(input)).toThrow('embedded PNG or JPEG');
    delete entry.source;
    expect(() => engine.validate(input)).toThrow('source is required');
    delete input.layers;
    expect(() => engine.validate(input)).toThrow('layers is required');
  });

  test('bounds the decoded project, including hidden elements, before image or hash work', async () => {
    const input = project(Array.from({ length: 8 }, (_, i) => layer(String(i))));
    expect(engine.validate(input).layers).toHaveLength(8);
    input.layers.push(layer('extra'));
    expect(() => engine.validate(input)).toThrow('8 image layers');
    input.layers.pop();
    Object.assign(input.layers[0].source, { width: 4000, height: 4000 });
    input.layers[0].visible = false;
    const digest = jest.fn();
    await expect(engine.verifySource(input, { crypto: { subtle: { digest } } })).rejects.toThrow('16 million');
    expect(digest).not.toHaveBeenCalled();
  });

  test('counts actual embedded bytes, including each occurrence of a duplicate', () => {
    const bytes = Buffer.alloc(engine.MAX_LAYER_BYTES);
    const full = source(bytes, 8, 4, 'full');
    const input = project([layer('first', { source: full }), layer('second', { source: full })]);
    expect(engine.validate(input).layers).toHaveLength(2);
    input.layers.push(layer('third', { source: full, visible: false }));
    expect(() => engine.validate(input)).toThrow('24 MiB');
    full.dataUrl = full.dataUrl.replace(/=$/, 'A');
    expect(() => engine.validate(input)).toThrow('8 MiB');
  });

  test('rejects oversized, non-image, mismatched or animated inputs before decoding', async () => {
    const big = { type: 'image/png', size: engine.MAX_LAYER_BYTES + 1, arrayBuffer: jest.fn() };
    await expect(engine.sourceFromFile(big, 'upload')).rejects.toThrow('size');
    expect(big.arrayBuffer).not.toHaveBeenCalled();
    for (const type of ['image/jpeg', 'image/svg+xml']) {
      await expect(engine.sourceFromFile(new Blob([logo], { type }), 'upload')).rejects.toThrow();
    }
    const animation = Buffer.from(logo);
    animation.write('acTL', 37);
    await expect(engine.sourceFromFile(new Blob([animation], { type: 'image/png' }), 'upload')).rejects.toThrow('Animated');
    const input = project();
    input.layers[0].source = source(animation, 8, 4, 'upload');
    await expect(engine.verifySource(input)).rejects.toThrow('Animated');
    await expect(engine.sourceFromFile(new Blob([logo.subarray(0, 34)], { type: 'image/png' }), 'upload')).rejects.toThrow('incomplete');
  });
});

describe('Shared Canvas and SVG placement', () => {
  const background = { width: 60, height: 40 };
  const first = { naturalWidth: 8, naturalHeight: 4 };
  const second = { naturalWidth: 8, naturalHeight: 4 };
  function context() {
    return { canvas: background, save: jest.fn(), restore: jest.fn(), translate: jest.fn(), rotate: jest.fn(),
      setTransform: jest.fn(), clearRect: jest.fn(), drawImage: jest.fn(), fillText: jest.fn(), measureText: () => ({ width: 10 }) };
  }

  test('keeps image stacking and aspect ratio, with lettering above the visible graphics', () => {
    const input = project([layer('first', { rotation: -90, locked: true }), layer('hidden', { visible: false }),
      layer('second', { x: .25, y: .5, width: .5, rotation: 180, name: '<script>alert(1)</script>' })]);
    input.labels.push({ id: 'line', text: 'Été', x: .1, y: .7, fontSize: 7, color: '#888', background: null, align: 'left' });
    const ctx = context();
    engine.draw(ctx, input, background, new Map([['second', second], ['first', first]]));
    expect(ctx.drawImage.mock.calls).toEqual([[background, 0, 0, 60, 40], [first, -6, -3, 12, 6], [second, -15, -7.5, 30, 15]]);
    expect(ctx.rotate.mock.calls).toEqual([[-Math.PI / 2], [Math.PI]]);
    expect(ctx.translate.mock.calls).toEqual([[30, 10], [15, 20]]);
    expect(ctx.drawImage.mock.invocationCallOrder[2]).toBeLessThan(ctx.fillText.mock.invocationCallOrder[0]);
    expect(ctx.restore).toHaveBeenCalledTimes(3);
    const svg = engine.svg(input);
    expect(svg).toContain('data-layer-id="first" transform="translate(30 10) rotate(-90)"><image x="-6" y="-3" width="12" height="6"');
    expect(svg).toContain('data-layer-id="second" transform="translate(15 20) rotate(180)"><image x="-15" y="-7.5" width="30" height="15"');
    expect(svg.indexOf('id="first"')).toBeLessThan(svg.indexOf('id="second"'));
    expect(svg.indexOf('id="second"')).toBeLessThan(svg.indexOf('data-label-id="line"'));
    expect(svg).not.toContain('hidden');
    expect(svg).not.toContain('<script>');
    expect(svg.split(input.layers[0].source.dataUrl)).toHaveLength(3);
  });

  test('does not paint a partial canvas if a visible layer is missing or has the wrong dimensions', () => {
    const ctx = context();
    for (const images of [new Map(), new Map([['crest', { width: 8, height: 5 }]])]) {
      expect(() => engine.draw(ctx, project(), background, images)).toThrow('layer dimensions');
    }
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(ctx.drawImage).not.toHaveBeenCalled();
  });
});
