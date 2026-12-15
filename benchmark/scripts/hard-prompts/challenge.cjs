'use strict';

// Run with Node to regenerate the optional challenge library. All inputs are
// fictional. Keep one short, unambiguous machine-checkable answer per task.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

function task(name, category, prompt, answer) {
    return {
        name, category, level: 5,
        prompt: prompt + ' Return only a JSON object with exactly the requested keys.',
        expected_tokens: 90, expected_answer: JSON.stringify(answer),
        scoring_plan: 'deterministic', evaluation_authority: 'deterministic',
        deterministic_scoring: { type: 'json', strict: true },
        output_contract: { type: 'json_schema', required_keys: Object.keys(answer), forbidden_extra_keys: true }
    };
}

function* permutations(s, prefix = '') {
    if (!s) yield prefix;
    for (const letter of s) yield* permutations(s.replace(letter, ''), prefix + letter);
}

function* subsets(items, n) {
    if (n === 0) {
        yield [];
        return;
    }
    for (let i = 0; i + n <= items.length; i++) {
        for (const tail of subsets(items.slice(i + 1), n - 1)) yield [items[i], ...tail];
    }
}

function lattice() {
    const paths = [];
    function walk(x, y, steps, turns, crossed) {
        if (turns > 5 || x > 6 || y > 5 || (x === 2 && y === 2) || (x === 5 && y === 3)) return;
        crossed += Number((x === 3 && y === 1) || (x === 4 && y === 4));
        if (x === 6 && y === 5) {
            if (turns === 5 && crossed === 1) paths.push(steps);
            return;
        }
        walk(x + 1, y, steps + 'E', turns + Number(steps.endsWith('N')), crossed);
        walk(x, y + 1, steps + 'N', turns + Number(steps.endsWith('E')), crossed);
    }
    walk(0, 0, '', 0, 0);
    assert(paths.length > 1);
    return task('Checkpoint Paths With Five Turns', 'math',
        'From (0,0) reach (6,5) using E = (1,0) and N = (0,1). Avoid (2,2) and (5,3). Visit exactly one of (3,1) and (4,4). ' +
        'The direction must change exactly five times. Give count (number of paths) and first (lexicographically smallest path string with E before N).',
        { count: paths.length, first: paths.sort()[0] });
}

function cards() {
    const deck = Array.from({ length: 12 }, (_, i) => i + 1);
    const deals = [...subsets(deck, 5)].filter(hand =>
        hand.reduce((s, n) => s + n, 0) % 5 === 0 && hand.filter(n => n % 2).length === 3);
    const favorable = deals.filter(hand => hand.filter(n => hand.includes(n + 1)).length === 1);
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const g = gcd(favorable.length, deals.length);
    assert(g > 1 && favorable.length < deals.length && favorable.length > 0);
    return task('Conditional Adjacency Probability', 'math',
        'Draw five distinct cards uniformly without replacement from the integers 1 through 12. Exactly three drawn cards are odd and the sum is divisible by 5. ' +
        'Given both facts, what is the probability that exactly one pair differs by one? A run of length three contributes two pairs. ' +
        'Give numerator and denominator as integers in lowest terms, and hands as the number of unordered hands satisfying both given facts.',
        { numerator: favorable.length / g, denominator: deals.length / g, hands: deals.length });
}

function residue() {
    const accepted = [];
    for (let n = 10000; n < 100000; n++) {
        if (n % 13 !== 5 || n % 17 !== 7 || n % 19 !== 11) continue;
        const digits = [...String(n)].map(Number);
        if (new Set(digits).size === 5 && digits[0] < digits[4]) accepted.push(n);
    }
    assert(accepted.length > 1);
    return task('Distinct Digit Congruences', 'math',
        'Find all five-digit positive integers whose residues modulo 13, 17 and 19 are respectively 5, 7 and 11. ' +
        'All digits must be distinct and the first digit must be smaller than the last. Give values as an ascending array of integers and sum as their integer total.',
        { values: accepted, sum: accepted.reduce((s, n) => s + n, 0) });
}

function assignment() {
    const costs = [[9, 3, 7, 4, 8], [9, 8, 3, 7, 5], [3, 5, 8, 4, 6], [5, 3, 4, 8, 6], [7, 4, 6, 3, 8]];
    const feasible = [...permutations('12345')].filter(([a, b, c, d, e]) =>
        a < d && Math.abs(b - e) !== 1 && (c === '1') !== (e === '4'));
    const cost = order => [...order].reduce((sum, digit, i) => sum + costs[i][digit - 1], 0);
    const min = Math.min(...feasible.map(cost));
    const opt = feasible.filter(order => cost(order) === min);
    assert(opt.length > 1);
    return task('Dispatch Under Exclusive Conditions', 'agent',
        'Assign one distinct route 1 through 5 to each courier A through E. The cost matrix in courier order, columns in route order, is ' + JSON.stringify(costs) +
        '. A must get a lower route number than D. The routes of B and E cannot be consecutive numbers. Exactly one condition must hold out of C gets route 1 and E gets route 4. ' +
        'Minimize total cost. Give cost, count (number of minimum-cost assignments) and routes (lexicographically first optimal five-digit string in courier order).',
        { cost: min, count: opt.length, routes: opt.sort()[0] });
}

function ordering() {
    const orders = [...permutations('ABCDEFGH')].filter(order => {
        const at = id => order.indexOf(id);
        const before = (a, b) => at(a) < at(b);
        return before('A', 'D') && before('C', 'D') && before('D', 'G') && before('B', 'F')
            && before('F', 'H') && at('E') === at('B') + 2 && Math.abs(at('A') - at('C')) > 1
            && before('E', 'D') !== before('G', 'F') && at('H') !== 7;
    });
    assert(orders.length > 1);
    return task('Build Orders With Interlocked Steps', 'reasoning',
        'Place each letter A through H once in a line. A and C both precede D, which precedes G. B precedes F, which precedes H. ' +
        'E is exactly two positions after B. A and C are not adjacent. Exactly one of the statements "E precedes D" and "G precedes F" is true. H cannot be last. ' +
        'Give count (number of valid orders), first and last (lexicographic extremes as eight-letter strings).',
        { count: orders.length, first: orders[0], last: orders.at(-1) });
}

function transit() {
    const edges = [[0, 1, 3], [0, 2, 6], [1, 2, 2], [1, 3, 6], [1, 4, 9], [2, 3, 4],
        [2, 5, 10], [3, 4, 2], [3, 5, 5], [4, 6, 5], [5, 6, 3]];
    const costs = [];
    function visit(node, path, weights) {
        if (node === 6) {
            weights.forEach((w, i) => costs.push({
                path, coupon: path.slice(i, i + 2), fare: weights.reduce((a, b) => a + b, 0) - Math.floor(w / 2)
            }));
            return;
        }
        for (const [from, to, weight] of edges) if (node === from) visit(to, path + to, [...weights, weight]);
    }
    visit(0, '0', []);
    const best = Math.min(...costs.map(x => x.fare));
    const opt = costs.filter(x => x.fare === best);
    assert(opt.length > 1);
    return task('Transit Fare With One Coupon', 'agent',
        'Travel from 0 to 6 using only these directed [from,to,fare] trips ' + JSON.stringify(edges) +
        '. Apply one coupon to exactly one trip. It changes that fare to half rounded up. A plan is the entire route and the trip discounted. ' +
        'Give fare (minimum total), count (number of optimal plans), path (first optimal path as a digit string in lexicographic order) and coupon ' +
        '(first optimal discounted trip on that path, in travel order, as a two-digit string).',
        { fare: best, count: opt.length, path: opt[0].path, coupon: opt[0].coupon });
}

function cache() {
    const trace = 'W1 R2 W3 R1 R4 W2 R3 W5 R2 W6 R1 R5 W3 R6 R4 W1 R4 W2 R6 R5';
    const resident = new Map();
    let misses = 0, writes = 0;
    for (const token of trace.split(' ')) {
        const page = Number(token[1]);
        const dirty = resident.get(page) || token[0] === 'W';
        if (!resident.delete(page)) {
            misses++;
            if (resident.size === 3) {
                const [old, modified] = resident.entries().next().value;
                writes += Number(modified);
                resident.delete(old);
            }
        }
        resident.set(page, dirty);
    }
    return task('Write Back Page Trace', 'coding',
        'Simulate an empty three-page cache on this trace in order. ' + trace + '. R reads, W writes. A miss on either operation loads the page. ' +
        'Every access makes the page most recently used. Evict the least recently used page when a miss finds the cache full. A write sets the dirty bit until eviction. ' +
        'Count one write-back per dirty eviction. Do not flush at the end. Give misses, writes (write-backs), pages (page numbers from least to most recent) ' +
        'and dirty (remaining dirty page numbers in ascending order).',
        { misses, writes, pages: [...resident.keys()], dirty: [...resident.keys()].filter(k => resident.get(k)).sort() });
}

function snapshots() {
    // Integer operations are exact. Capture each step's original index in a
    // closure, keep a live array reference and evaluate in reverse order.
    const a = [3, 1, 4, 1, 5], f = [];
    for (let i = 0; i < 7; i++) {
        const x = a[i % 5];
        f.push(() => a[(i + x) % 5] + x);
        a[(i + 2) % 5] = (2 * x + a[(i + 3) % 5]) % 11;
    }
    const out = [];
    while (f.length) {
        const y = f.pop()();
        out.push(y);
        a[y % 5] += 1;
    }
    return task('Deferred Read Closures', 'coding',
        'Trace the following JavaScript. Give arrays out and a after the loop finishes.\n' +
        'const a = [3,1,4,1,5], f = [], out = []\n' +
        'for (let i = 0; i < 7; i++) {\n  const x = a[i % 5]\n  f.push(() => a[(i + x) % 5] + x)\n  a[(i + 2) % 5] = (2*x + a[(i + 3) % 5]) % 11\n}\n' +
        'while (f.length) {\n  const y = f.pop()()\n  out.push(y)\n  a[y % 5] += 1\n}\n',
        { out, a });
}

function reverseChanges() {
    const s = 'GATTACAGCATTCGATACCAA';
    let text = s;
    const rounds = [];
    for (let i = 0; i < 4; i++) {
        const count = { AT: 0, CA: 0, TT: 0 };
        text = text.replace(/AT|CA|TT/g, pair => {
            count[pair]++;
            return { AT: 'TCA', CA: 'AT', TT: 'C' }[pair];
        });
        text = [...text].reverse().join('');
        rounds.push(Object.values(count).reduce((a, b) => a + b, 0));
    }
    return task('Four Pass String Rewrite', 'instruction',
        'Start with the character string ' + s + '. In each round scan left to right. At the current position replace AT with TCA, CA with AT, or TT with C. ' +
        'When a rule matches consume both original characters, otherwise copy the current character and consume one. Never scan the replacement in the same round. ' +
        'Reverse the whole result at the end of each round. After four rounds give text (final string) and counts (array of number of replacements in each round in order).',
        { text, counts: rounds });
}

function ledger() {
    const log = ['A2+7', 'B1+5', 'A1+4', 'C3+8', 'D1+3', 'B2-1', 'C2+6', 'A2+7', 'D3+2', 'B1+5', 'A3-2', 'B4+9', 'C1-1', 'A5+4', 'C2+6', 'D2-4', 'A4+3'];
    const credits = {};
    const held = [];
    for (const id of 'ABCD') {
        const amounts = new Map(log.filter(x => x[0] === id).map(x => [Number(x[1]), Number(x.slice(2))]));
        let seq = 1;
        credits[id] = 0;
        while (amounts.has(seq)) {
            credits[id] += amounts.get(seq);
            amounts.delete(seq++);
        }
        for (const k of amounts.keys()) held.push(id + k);
    }
    return task('Out Of Order Ledger Replay', 'instruction',
        'Each token below gives account (A to D), sequence digit and signed amount. ' + log.join(' ') + '. ' +
        'Each account starts at zero. Apply at most once per account and sequence. Within an account apply in increasing sequence from 1, leaving all entries after the first gap pending. ' +
        'Every late arrival unlocks all now contiguous entries. Negative balances are allowed. Give balances (object with keys A through D and signed totals as values) ' +
        'and held (sorted array of pending account-sequence strings such as "A6").',
        { balances: credits, held: held.sort() });
}

function codeword() {
    const clues = [['01234', 0, 4], ['26415', 1, 2], ['15620', 1, 3], ['35146', 1, 2]];
    const possible = [];
    for (const digits of subsets([...'0123456'], 5)) {
        for (const word of permutations(digits.join(''))) {
            if (clues.every(([guess, exact, indirect]) => {
                const hits = [...guess].filter((x, i) => x === word[i]).length;
                return hits === exact && [...guess].filter(x => word.includes(x)).length === hits + indirect;
            })) possible.push(word);
        }
    }
    possible.sort();
    assert(possible.length > 1);
    return task('Tile Deduction With Partial Matches', 'reasoning',
        'A strip has five distinct tiles from 0 through 6 and may begin with zero. Each clue [guess, exact, misplaced] gives the number of guessed tiles ' +
        'in the correct position and the number present in a different position. All clues are exact. ' + JSON.stringify(clues) + '. ' +
        'Give count (number of solutions), first and last (smallest and largest valid five-character strings in lexicographic order).',
        { count: possible.length, first: possible[0], last: possible.at(-1) });
}

function scheduler() {
    const jobs = [['A', 0, 7], ['B', 2, 4], ['C', 2, 2], ['D', 5, 5], ['E', 8, 4], ['F', 10, 1]];
    const ready = [];
    let time = 0;
    const finish = {};
    let order = '';
    const release = () => {
        while (jobs.length && jobs[0][1] <= time) ready.push(jobs.shift());
    };
    const input = JSON.stringify(jobs);
    release();
    while (ready.length) {
        const job = ready.shift();
        order += job[0];
        const run = Math.min(3, job[2]);
        time += run;
        job[2] -= run;
        release();
        if (job[2]) ready.push(job);
        else finish[job[0]] = time;
    }
    return task('Round Robin With Arrival Ties', 'coding',
        'Simulate a single CPU with [job,arrival,required CPU time] records ' + input +
        '. Start at time zero. Use first-in first-out round robin with a quantum of 3 and no overhead. ' +
        'Arrivals join the tail immediately in input order, including arrivals exactly at a slice boundary before the interrupted job rejoins the tail. ' +
        'A job that finishes early frees the CPU immediately. Give order (one job letter per slice as a string) and finish (object mapping each letter to its completion time).',
        { order, finish });
}

function build() {
    return [lattice, cards, residue, assignment, ordering, transit, cache, snapshots,
        reverseChanges, ledger, codeword, scheduler].map(make => make());
}
if (require.main === module) {
    const filename = path.join(__dirname, '../../data/benchmark-prompts-challenge.json');
    fs.writeFileSync(filename, JSON.stringify(build(), null, 2) + '\n');
}
module.exports = { build };
