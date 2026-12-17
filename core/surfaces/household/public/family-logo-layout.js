'use strict';

// Only decoded drawing and sticker pixels enter the layout. No reads of the
// catalogue or the network. Positions stay editable in the ordinary composer.
(function exposeFamilyLogoLayout(root) {
  const W = 320, H = 240;
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));

  function sample(image, width, height) {
    try {
      const grid = document.createElement('canvas');
      grid.width = width; grid.height = height;
      const ctx = grid.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    } catch {
      // A browser can restrict canvas readback. Keep a geometric layout.
      return null;
    }
  }

  // An emblem can be off-centre inside a large transparent PNG. Estimate
  // visible bounds without trimming the actual pixels or changing the source.
  function measure(background, icon) {
    const width = icon.width / background.width, height = icon.height / background.height;
    const unit = Math.max(width, height);
    const box = { w: width / unit, h: height / unit, inkW: 1, inkH: 1, dx: 0, dy: 0 };
    const side = 96, pixels = sample(icon, side, side);
    if (!pixels) return box;
    let left = side, right = 0, top = side, bottom = 0;
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        if (pixels[(y * side + x) * 4 + 3] < 12) continue;
        left = Math.min(left, x); right = Math.max(right, x + 1);
        top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
      }
    }
    if (left >= right) return box;
    return { ...box, inkW: (right - left) / side, inkH: (bottom - top) / side,
      dx: ((left + right) / side - 1) / 2, dy: ((top + bottom) / side - 1) / 2 };
  }

  // The slider measures the full source relative to its largest fit. Keep
  // even transparent margins inside each slot so touch targets don't overlap.
  function fit(box, x, y, width, height, inkWidth, inkHeight) {
    const { w, h, inkW, inkH, dx, dy } = box;
    const size = clamp(Math.floor(100 * Math.min(width / w, height / h,
      inkWidth / (w * inkW), inkHeight / (h * inkH)) + 1e-8), 5, 100);
    const center = (at, shift, span, limit) => {
      const slack = Math.max(0, (limit - span) / 2);
      return clamp(at + clamp(-shift * span, -slack, slack), span / 2, 1 - span / 2);
    };
    return { x: center(x, dx, w * size / 100, width), y: center(y, dy, h * size / 100, height), size };
  }

  function frame(boxes) {
    const count = boxes.length;
    const firstRow = count > 2 ? Math.ceil(count / 2) : 0;
    return boxes.map((box, i) => {
      const top = i < firstRow;
      const row = top ? firstRow : count - firstRow;
      const offset = top ? i : i - firstRow;
      const x = row === 1 ? (count === 1 ? .84 : .5) : .16 + .68 * offset / (row - 1);
      return fit(box, x, top ? .15 : .85, Math.min(.27, .60 / Math.max(1, row - 1)), .25, .19, .18);
    });
  }

  // At the far side of a rink, look for white panels above a yellow kick
  // plate, a contrasting top rail, and a broad expanse of ice below. Vote
  // across columns to avoid mistaking a jersey or a sign for the boards.
  function rink(data) {
    if (!data) return null;
    const ice = new Uint16Array(H), columns = Array.from({ length: W }, () => []);
    const votes = new Uint16Array(H);
    for (let x = 0; x < W; x++) {
      let start = 0, end = 0, lastRail = -H;
      for (let y = 0; y < H; y++) {
        const k = (y * W + x) * 4, r = data[k], g = data[k + 1], b = data[k + 2];
        if (data[k + 3] < 210) { start = end = 0; continue; }
        if (r > 115 && g > 140 && b > 154 && b >= r - 24 && g >= r - 30) ice[y]++;
        const yellow = r > 154 && g > 90 && b < g * .75 && r > b + 60;
        if (yellow && y - end <= 3 && end - start >= H * .05 && end - start <= H * .34 && start - lastRail <= 5) {
          columns[x].push({ start, end });
          for (let row = Math.max(0, end - 10); row <= Math.min(H - 1, end + 10); row++) votes[row]++;
          start = end = 0;
        }
        if (Math.min(r, g, b) >= 145 && Math.max(r, g, b) - Math.min(r, g, b) < 65) {
          if (!end || y > end) start = y;
          end = y + 1;
        } else if (!yellow && (Math.max(r, g, b) < 165 || r > g + 35 || b > r + 45)) lastRail = y;
      }
    }

    const base = votes.indexOf(Math.max(...votes));
    if (votes[base] < W * .35) return null;
    const strip = columns.map(col => col.find(panel => Math.abs(panel.end - base) <= 12));
    let first = -1, last = -1;
    for (let y = base; y < H; y++) {
      if (ice[y] >= W * .55) {
        if (first < 0) first = y;
        last = y;
      }
      if (y - Math.max(base, last) > H * .10) break;
    }
    if (last - first < H * .19) return null;
    // A thin vertical join can be lighter than the colour threshold for a
    // post. Prefer a clear panel if the seam is darker than both neighbours.
    strip.forEach((panel, x) => {
      if (!panel || x === 0 || x === W - 1) return;
      let difference = 0;
      for (let row = panel.start + 2; row < panel.end - 2; row++) {
        const green = (row * W + x) * 4 + 1;
        difference += (data[green - 4] + data[green + 4]) / 2 - data[green];
      }
      panel.join = difference > (panel.end - panel.start - 4) * 4;
    });
    const top = Math.max(first, ...strip.map(panel => panel?.end || 0)) / H;
    return { strip, top, bottom: (last + 1) / H };
  }

  function panelSlot(box, strip, index, count) {
    const target = (index + .5) / count;
    const padding = 1 / W;
    let best, score = -Infinity;
    // Search inside each sponsor's own interval. Reject slots where a post,
    // player or sloping rail crosses the proposed emblem.
    for (let column = 0; column < W; column++) {
      const x = (column + .5) / W;
      const panel = strip[column];
      const width = .94 / count - 2 * Math.abs(x - target);
      if (!panel || width < .05) continue;
      let { start, end } = panel;
      for (let pass = 0; pass < 2; pass++) {
        const h = (end - start) / H;
        const slot = fit(box, x, (start + end) / (2 * H), width, h, width * .88, h * .86);
        const w = box.w * slot.size / 100, height = box.h * slot.size / 100;
        const center = slot.x + box.dx * w;
        const left = Math.floor((center - box.inkW * w / 2 - padding) * W);
        const right = Math.ceil((center + box.inkW * w / 2 + padding) * W);
        let holes = 0, joins = 0;
        for (let j = left; j < right; j++) {
          const other = strip[j];
          if (!other) { holes++; continue; }
          if (other.join) joins++;
          start = Math.max(start, other.start);
          end = Math.min(end, other.end);
        }
        if (holes > (right - left) * .07 || end <= start) break;
        if (pass === 0) continue;
        if ((slot.y - height / 2) * H < start || (slot.y + height / 2) * H > end) break;
        const rank = slot.size - count * Math.abs(x - target) * 10 - holes - joins;
        if (rank > score) { best = slot; score = rank; }
      }
    }
    return best;
  }

  // Summed-area table over the same small sample as the board detector.
  // Count dark, saturated or transparent objects and abrupt light/dark edges
  // (including pale jerseys). Smooth blue shadows and skate marks are common.
  function iceObstacles(data) {
    const stride = W + 1;
    const sums = new Uint32Array(stride * (H + 1));
    for (let y = 0; y < H; y++) {
      let total = 0;
      for (let x = 0; x < W; x++) {
        const k = 4 * (y * W + x), r = data[k], g = data[k + 1], b = data[k + 2];
        if (data[k + 3] < 220 || r < 118 || g < 147 || b < 161 ||
            r > g + 20 || g > b + 22 || b > r + 94 ||
            (x && Math.abs(g - data[k - 3]) > 45) ||
            (y && Math.abs(g - data[k + 1 - W * 4]) > 45)) total++;
        const index = y * stride + x + 1;
        sums[index + stride] = sums[index] + total;
      }
    }
    return (left, top, right, bottom) => {
      const l = Math.floor(left * W), r = Math.ceil(right * W);
      const t = Math.floor(top * H) * stride, b = Math.ceil(bottom * H) * stride;
      return sums[b + r] - sums[t + r] - sums[b + l] + sums[t + l];
    };
  }

  // Estimate a level camera from the far edge of the ice. The far half
  // is more foreshortened. The top edge of each crest draws in towards
  // centre ice, remaining inside its original editable bounding box.
  function projection(surface, x, y, height) {
    const span = surface.bottom - surface.top;
    const depth = (y - surface.top) / span;
    const compression = clamp(.45 + .25 * depth + .20 * (span - .45), .42, .8);
    const distance = y - surface.top + .34;
    const taper = clamp(height * compression / (distance + height * compression / 2), .06, .26);
    return { compression, taper, skew: (.5 - x) * taper };
  }

  function iceSlots(data, surface, boxes) {
    const obstacles = iceObstacles(data);
    const { top, bottom } = surface, span = bottom - top;
    let checkIce = false;
    const rows = boxes.map((box, index) => {
      const target = boxes.length === 1 ? .5 : index ? .72 : .28;
      const limit = fit(box, target, .5, .42, .52, .27, .26).size;
      const minimum = Math.max(5, Math.ceil(limit * .45));
      let fallback;
      const candidates = [];
      for (let row = Math.ceil(top * H); row < bottom * H; row += 2) {
        const y = row / H;
        let best;
        for (let size = limit; size >= minimum; size--) {
          const w = box.w * size / 100, h = box.h * size / 100;
          const ice = projection(surface, target, y, h);
          const half = h * ice.compression / 2;
          if (y - half < top + .012 || y + half > bottom - .012) continue;
          // Reject any obstacle inside a padded footprint. Using the outer
          // rectangle also protects thin details and anti-aliased edges.
          for (let step = 0; step <= 28; step++) {
            const offset = (step % 2 ? -1 : 1) * Math.ceil(step / 2) * .0125;
            const x = target + offset;
            if (x - w / 2 < index / boxes.length + .018 ||
                x + w / 2 > (index + 1) / boxes.length - .018) continue;
            const hits = obstacles(x - w / 2 - .012, y - half - .012, x + w / 2 + .012, y + half + .012);
            if (hits && size !== minimum) continue;
            const score = size / limit - Math.abs(offset) - Math.abs((y - top) / span - .5) * .24;
            if (hits) {
              // An obstructed half must not displace a safe crest on the
              // other half. Keep the smallest, least obstructed alternative.
              const penalty = hits / ((w + .024) * (2 * half + .024) * W * H);
              if (!fallback || score - 10 * penalty > fallback.score) {
                fallback = { score: score - 10 * penalty, slot: { x, y, size, ice: projection(surface, x, y, h) } };
              }
              continue;
            }
            if (!best || score > best.score) {
              best = { score, slot: { x, y, size, ice: projection(surface, x, y, h) } };
            }
            break; // offsets are in order of distance from the target
          }
          if (best && (size - 1) / limit <= best.score) break;
        }
        if (best) candidates.push(best);
      }
      if (!candidates.length && fallback) {
        checkIce = true;
        return [fallback];
      }
      return candidates;
    });
    // Prefer a pair at the same depth but allow staggered positions when
    // the two halves are obstructed at different heights.
    let score = -Infinity, result;
    for (const left of rows[0]) {
      if (!rows[1]) {
        if (left.score > score) { score = left.score; result = [left.slot]; }
        continue;
      }
      for (const right of rows[1]) {
        const rank = left.score + right.score - Math.abs(left.slot.y - right.slot.y) / span
          - .5 * Math.abs(left.slot.x + right.slot.x - 1);
        if (rank > score) { score = rank; result = [left.slot, right.slot]; }
      }
    }
    return result && { slots: result, checkIce };
  }

  function arrange({ plan, background, icons }) {
    if (!Array.isArray(icons) || !icons.length || icons.length > 8 || plan?.items?.length !== icons.length ||
      !['rink', 'frame'].includes(plan.layout)) throw new TypeError('Invalid sticker layout');
    const boxes = icons.map(icon => measure(background, icon));
    if (plan.layout === 'frame') return { placements: frame(boxes), detected: false };
    const boards = plan.items.filter(item => item.role === 'board').length;
    const teams = boxes.length - boards;
    const pixels = sample(background, W, H);
    const surface = rink(pixels);
    const slots = surface ? boxes.filter((_, i) => plan.items[i].role === 'board')
      .map((box, i) => panelSlot(box, surface.strip, i, boards)) : [];
    const detected = !!surface && slots.every(Boolean);
    const teamBoxes = boxes.filter((_, i) => plan.items[i].role === 'team');
    const onIce = detected && teams > 0 && teams <= 2 && teams === teamBoxes.length
      ? iceSlots(pixels, surface, teamBoxes) : null;
    const { top, bottom } = detected ? surface : { top: .39, bottom: .95 };
    let sponsor = 0, team = 0;
    const placements = boxes.map((box, i) => {
      if (plan.items[i].role === 'board') {
        if (detected) return slots[sponsor++];
        return fit(box, (sponsor++ + .5) / boards, .21, .84 / boards, .26, .72 / boards, .16);
      }
      if (onIce) return onIce.slots[team++];
      const x = .06 + .88 * (team++ + .5) / teams;
      const span = bottom - top;
      return fit(box, x, (top + bottom) / 2, .81 / teams, Math.min(.43, span * .90),
        Math.min(.30, .63 / teams), Math.min(.26, span * .60));
    });
    return { placements, detected, checkIce: teamBoxes.length > 0 && (!onIce || onIce.checkIce) };
  }

  root.FamilyLogoLayout = Object.freeze({ arrange });
})(window);
