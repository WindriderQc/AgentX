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

  function arrange({ plan, background, icons }) {
    if (!Array.isArray(icons) || !icons.length || icons.length > 8 || plan?.items?.length !== icons.length ||
      !['rink', 'frame'].includes(plan.layout)) throw new TypeError('Invalid sticker layout');
    const boxes = icons.map(icon => measure(background, icon));
    if (plan.layout === 'frame') return { placements: frame(boxes), detected: false };
    const boards = plan.items.filter(item => item.role === 'board').length;
    const teams = boxes.length - boards;
    const surface = rink(sample(background, W, H));
    const slots = surface ? boxes.filter((_, i) => plan.items[i].role === 'board')
      .map((box, i) => panelSlot(box, surface.strip, i, boards)) : [];
    const detected = !!surface && slots.every(Boolean);
    const { top, bottom } = detected ? surface : { top: .39, bottom: .95 };
    let sponsor = 0, team = 0;
    const placements = boxes.map((box, i) => {
      if (plan.items[i].role === 'board') {
        if (detected) return slots[sponsor++];
        return fit(box, (sponsor++ + .5) / boards, .21, .84 / boards, .26, .72 / boards, .16);
      }
      const x = .06 + .88 * (team++ + .5) / teams;
      const span = bottom - top;
      return fit(box, x, (top + bottom) / 2, .81 / teams, Math.min(.43, span * .90),
        Math.min(.30, .63 / teams), Math.min(.26, span * .60));
    });
    return { placements, detected };
  }

  root.FamilyLogoLayout = Object.freeze({ arrange });
})(window);
