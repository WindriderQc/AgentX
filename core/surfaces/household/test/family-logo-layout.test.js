'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runInNewContext } = require('node:vm');
const { readFileSync } = require('node:fs');
const script = readFileSync(require.resolve('../public/family-logo-layout'), 'utf8');

function engine({ blocked = false } = {}) {
  const window = {}, calls = [];
  const document = { createElement(tag) {
    assert.equal(tag, 'canvas');
    let source;
    return { getContext() {
      return {
        drawImage(image, x, y, w, h) {
          calls.push([w, h]);
          source = image;
        },
        getImageData(x, y, w, h) {
          if (blocked) throw new Error('No readback');
          const data = new Uint8ClampedArray(w * h * 4);
          for (let row = 0; row < h; row++) {
            for (let col = 0; col < w; col++) data.set(source.pixel(col / w, row / h), (row * w + col) * 4);
          }
          return { data };
        }
      };
    } };
  } };
  runInNewContext(script, { window, document });
  return { arrange: window.FamilyLogoLayout.arrange, calls };
}

const white = [250, 249, 246, 255], navy = [15, 45, 100, 255], crimson = [204, 34, 25, 255];
const yellow = [244, 174, 32, 255], ice = [202, 222, 239, 255];
const square = { width: 180, height: 180, pixel: () => navy };
const wide = { width: 1500, height: 1000, pixel: (x, y) =>
  (x > .18 && x < .82 && y > .15 && y < .85) ? navy : [0, 0, 0, 0] };
const four = ['team', 'board', 'board', 'team'];
const rinkPlan = { layout: 'rink', items: four.map(role => ({ role })) };
function arena({ top = .28, bottom = .43, rail = crimson, slope = 0, obstruction = false, floor = ice } = {}) {
  return { width: 1536, height: 1024, pixel(x, y) {
    const row = y - slope * x;
    if (row < top - .02) return navy;
    if (obstruction && x > .19 && x < .32 && row < bottom + .04) return crimson;
    if (row < top) return rail;
    if (row < bottom) return white;
    if (row < bottom + .02) return yellow;
    return floor;
  } };
}
function rect({ x, y, size, ice }, icon, base) {
  const scale = Math.min(base.width / icon.width, base.height / icon.height) * size / 100;
  const w = Math.round(icon.width * scale), h = Math.round(Math.round(icon.height * scale) * (ice?.compression ?? 1));
  const left = Math.round(x * base.width - w / 2 + 1e-8) / base.width;
  const top = Math.round(y * base.height - h / 2 + 1e-8) / base.height;
  return { left, top, right: left + w / base.width, bottom: top + h / base.height };
}
function check(placements, icons, background) {
  assert.equal(placements.length, icons.length);
  const boxes = [];
  placements.forEach((pos, i) => {
    assert(Number.isInteger(pos.size) && pos.size >= 5 && pos.size <= 100);
    const b = rect(pos, icons[i], background);
    assert(b.left >= 0 && b.top >= 0 && b.right <= 1 && b.bottom <= 1);
    for (const a of boxes) assert(b.right <= a.left || a.right <= b.left || b.bottom <= a.top || a.bottom <= b.top);
    boxes.push(b);
  });
  return boxes;
}

test('rink follows the real height and slope of blank boards, preserves role order and centres two teams on ice', () => {
  const { arrange } = engine();
  const icons = [wide, square, square, wide];
  for (const scene of [{ top: .14, bottom: .23, rail: navy, slope: .015 },
    { top: .37, bottom: .54, rail: crimson, slope: -.045 }]) {
    const background = arena(scene);
    const { placements, detected } = arrange({ plan: rinkPlan, background, icons });
    assert(detected);
    const [home, first, second, away] = check(placements, icons, background);
    for (const ad of [first, second]) {
      for (const x of [ad.left, ad.right]) {
        assert(ad.top >= scene.top + scene.slope * x);
        assert(ad.bottom <= scene.bottom + scene.slope * x);
      }
      assert(ad.bottom - ad.top >= (scene.bottom - scene.top) * .62);
    }
    assert(home.top > scene.bottom + .02 && away.top > scene.bottom + .02);
    assert(first.right < .5 && second.left > .5 && home.right < .5 && away.left > .5);
    assert(placements[0].size >= 28);
  }
});

test('a sponsor avoids the player in front of a panel', () => {
  const { arrange } = engine(), background = arena({ obstruction: true });
  const icons = [wide, square, square, wide];
  const { placements, detected } = arrange({ plan: rinkPlan, background, icons });
  assert(detected);
  const [,first] = check(placements, icons, background);
  assert(first.left > .32 || first.right < .19);
});

function occupied(obstacle) {
  const bg = arena();
  return { ...bg, pixel: (x, y) => y > .45 && obstacle(x, y) ? crimson : bg.pixel(x, y) };
}

test('crests choose a common strip of clear ice above or below skaters, with sponsors still upright', () => {
  const { arrange } = engine();
  const icons = [wide, square, square, wide];
  const byDepth = [];
  for (const near of [false, true]) {
    const occupiedRow = y => near ? y > .64 : y < .78;
    const background = occupied((x, y) => occupiedRow(y) && (Math.abs(x - .28) < .095 || Math.abs(x - .72) < .095));
    const result = arrange({ plan: rinkPlan, background, icons });
    assert(result.detected && !result.checkIce);
    const [home, first, second, away] = result.placements;
    const bounds = check(result.placements, icons, background);
    assert.equal(home.y, away.y);
    for (const box of [bounds[0], bounds[3]]) {
      assert(box.top > .45 && !occupiedRow(box.top) && !occupiedRow(box.bottom));
    }
    assert(!first.ice && !second.ice);
    assert(home.ice.skew > 0 && away.ice.skew < 0);
    assert(home.ice.taper > 0 && home.ice.taper <= .26);
    assert(home.ice.compression < 1 && home.ice.compression === away.ice.compression);
    byDepth.push(home.ice.compression);
  }
  assert(byDepth[1] < byDepth[0], 'farther marks should be more foreshortened');
});

test('staggered crests avoid skaters on opposite sides without crossing the centre line', () => {
  const { arrange } = engine();
  const background = occupied((x, y) => (x > .10 && x < .40 && y > .69) ||
    (x > .60 && x < .90 && y < .76));
  const icons = [square, square, square, square];
  const result = arrange({ plan: rinkPlan, background, icons });
  assert(result.detected && !result.checkIce);
  const [home, , , away] = check(result.placements, icons, background);
  assert(home.bottom < .69 && away.top > .76);
  assert(home.right < .5 && away.left > .5);
});

test('a crowded half warns without losing the projection or filling the other half with a fallback', () => {
  const { arrange } = engine();
  const background = occupied((x, y) => x < .5 && Math.floor(y * 50) % 4 === 0);
  const icons = [wide, square, square, wide];
  const result = arrange({ plan: rinkPlan, background, icons });
  assert(result.detected && result.checkIce);
  const [home, , , away] = result.placements;
  assert(home.ice && away.ice && home.size < away.size);
  check(result.placements, icons, background);
});

test('a narrow grey join between white panels is outside the sponsor emblem when there is space', () => {
  const { arrange } = engine(), base = arena();
  const background = { ...base, pixel: (x, y) =>
    x >= .49 && x <= .51 && y > .28 && y < .43 ? [207, 208, 210, 255] : base.pixel(x, y) };
  const plan = { layout: 'rink', items: [{ role: 'board' }] };
  const { placements, detected } = arrange({ plan, background, icons: [square] });
  assert(detected);
  const [box] = check(placements, [square], background);
  assert(box.right <= .49 || box.left >= .51);
});

test('board-only and team-only plans work without reserving an empty opposing side', () => {
  const { arrange } = engine();
  for (const roles of [['team'], ['board', 'board', 'board', 'board']]) {
    const background = arena();
    const plan = { layout: 'rink', items: roles.map(role => ({ role })) };
    const icons = roles.map(() => square);
    const { placements, detected } = arrange({ plan, background, icons });
    assert(detected);
    const boxes = check(placements, icons, background);
    if (roles.length === 1) assert.equal(placements[0].x, .5);
    else for (const box of boxes) assert(box.top > .28 && box.bottom < .43);
  }
});

test('a missing rail, non-ice floor or disabled canvas readback uses balanced, separated fallback slots', () => {
  for (const [background, blocked] of [[arena({ floor: navy }), false], [arena({ rail: white, top: .04 }), false],
    [{ ...arena(), pixel: () => white }, false], [arena(), true]]) {
    const { arrange } = engine({ blocked });
    const icons = [wide, square, square, wide];
    const result = arrange({ plan: rinkPlan, background, icons });
    assert.equal(result.detected, false);
    assert.equal(result.checkIce, true);
    assert(result.placements.every(slot => !slot.ice));
    assert.deepEqual(result, arrange({ plan: rinkPlan, background, icons }));
    const [home, first, second, away] = check(result.placements, icons, background);
    assert(first.bottom < home.top && second.bottom < away.top);
  }
});

test('frame keeps the subject clear and the image bounded with one to eight logos in any supported orientation', () => {
  const { arrange, calls } = engine();
  const tall = { ...square, height: 1024 };
  for (const [width, height] of [[4096, 3000], [640, 1024], [800, 800]]) {
    for (let n = 1; n <= 8; n++) {
      const background = { width, height }, icons = Array.from({ length: n }, (_, i) => [square, wide, tall][i % 3]);
      const plan = { layout: 'frame', items: icons.map(() => ({ role: 'badge' })) };
      const { placements } = arrange({ plan, background, icons });
      assert(placements.every(slot => !slot.ice));
      for (const box of check(placements, icons, background)) assert(box.bottom < .30 || box.top > .70);
    }
  }
  assert(calls.every(([w, h]) => w <= 96 && h <= 96));
});

test('the layout samples bounded thumbnails without changing the source, and rejects oversized plans', () => {
  const { arrange, calls } = engine();
  const background = Object.freeze({ ...arena(), width: 4096, height: 3000 });
  const icons = [wide, square, square, wide].map(Object.freeze);
  const result = arrange({ plan: rinkPlan, background, icons });
  assert(result.detected);
  assert(calls.length <= icons.length + 1 && calls.every(([w, h]) => w * h <= 320 * 240));
  assert.throws(() => arrange({ plan: rinkPlan, background, icons: [] }));
  assert.throws(() => arrange({ plan: { layout: 'frame', items: Array(9) }, background, icons: Array(9).fill(square) }));
});
