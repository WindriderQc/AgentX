import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyTriage, buildTriageCommands, nextBacklogMessage, continueBacklogMessage, scheduledTriageTools } from "../lib/tools.js";
import { matchRule, senderAddress, loadRules, resetRulesCache } from "../lib/triage-rules.js";
import { assertFullyRead, readReading } from "../lib/backlog-reading.js";

const rules = [
  { id: "r1", from: "@example-ci.test", category: "FYI" },
  { id: "r2", from: "alerts@example-ci.test", category: "Review" },
  { id: "r3", from: "example-ci.test", subjectContains: "Invoice", category: "Receipts" },
  { id: "r4", from: "@shop.test", category: "Urgent" },
  { id: "r5", from: "@quiet.test", category: "Newsletters", enabled: false },
];

test('an expired cached rule cannot keep classifying when Core becomes unavailable', async () => {
  const original = Date.now;
  let clock = 100000;
  Date.now = () => clock;
  resetRulesCache();
  try {
    const config = { coreUrl: 'http://expired-core.test' };
    assert.equal((await loadRules(config, async () => ({ ok: true, json: async () => ({ data: { rules } }) }))).length, rules.length);
    clock += 60001;
    assert.deepEqual(await loadRules(config, async () => { throw new Error('Synthetic outage'); }), []);
  } finally { Date.now = original; resetRulesCache(); }
});

test("sender address is taken from the display form", () => {
  assert.equal(senderAddress('"CI Bot" <Bot@Example-CI.test>'), "bot@example-ci.test");
  assert.equal(senderAddress("plain@site.test"), "plain@site.test");
  assert.equal(senderAddress("No address"), "");
});

test("the most specific enabled rule wins and action categories are never automatic", () => {
  assert.equal(matchRule(rules, { from: "Bot <bot@example-ci.test>", subject: "Run failed" }).id, "r1");
  assert.equal(matchRule(rules, { from: "bot@mail.example-ci.test", subject: "x" }).id, "r1");
  assert.equal(matchRule(rules, { from: "alerts@example-ci.test", subject: "x" }).id, "r2");
  assert.equal(matchRule(rules, { from: "alerts@example-ci.test", subject: "Your invoice #3" }).id, "r3");
  assert.equal(matchRule(rules, { from: "a@notexample-ci.test", subject: "x" }), null);
  assert.equal(matchRule(rules, { from: "a@shop.test", subject: "x" }), null);
  assert.equal(matchRule(rules, { from: "a@quiet.test", subject: "x" }), null);
});

test("an unreachable Core means no rules, never a failed triage", async () => {
  resetRulesCache();
  const value = await loadRules({ coreUrl: "http://core.test" }, async () => { throw new Error("offline"); });
  assert.deepEqual(value, []);
  resetRulesCache();
  const loaded = await loadRules({ coreUrl: "http://core.test" }, async (url) => {
    assert.equal(url, "http://core.test/api/secretary/triage-rules?enabled=true");
    return { ok: true, json: async () => ({ data: { rules } }) };
  });
  assert.equal(loaded.length, rules.length);
  resetRulesCache();
});

test("re-triage replaces the previous Secretary category that exists in the mailbox", () => {
  const plan = buildTriageCommands({ threadId: "t1", messageId: "m1", category: "FYI" }, {},
    ["Secretary/Review", "Secretary/Newsletters", "Secretary/FYI", "Secretary/Processed"]);
  assert.deepEqual(plan.removeLabels, ["Secretary/Newsletters", "Secretary/Review"]);
  const args = plan.commands[0].args;
  assert.ok(args.includes("--remove=Secretary/Newsletters,Secretary/Review"));
  const review = buildTriageCommands({ threadId: "t1", messageId: "m1", category: "Review" }, {}, ["Secretary/FYI"]);
  assert.deepEqual(review.removeLabels, ["Secretary/FYI"]);
});

test("scheduled triage refuses missing or malformed rules even when the interactive cache is warm", async () => {
  const config = { coreUrl: "http://scheduled.test" };
  const rule = { ...rules[0], id: "a".repeat(24), enabled: true, subjectContains: "invoice" };
  const fetchRules = rows => async () => Response.json({ ok: true, data: { rules: rows } });
  const requireRules = fetch => loadRules(config, fetch, { scheduled: true });
  await loadRules(config, fetchRules([rule]));
  await assert.rejects(requireRules(async () => { throw new Error("offline"); }), /verified set/);
  for (const entries of [undefined, {}, [null], [rule, rule], [{ ...rule, subjectContains: undefined }],
    [{ ...rule, from: "@" }], [{ ...rule, category: "Urgent" }], [{ ...rule, enabled: false }]]) {
    await assert.rejects(requireRules(fetchRules(entries)), /verified set/);
  }
  assert.deepEqual(await requireRules(fetchRules([])), []);
  assert.deepEqual(await requireRules(fetchRules([rule])), [rule]);
  resetRulesCache();
});

test("the scheduled tool stops before reading Gmail when Core cannot supply rules", () => withState(async config => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  try {
    const tools = scheduledTriageTools({ ...config, gogPath: "/never/run", coreUrl: "http://scheduled.test",
      auditLog: path.join(path.dirname(config.triageStateFile), "audit.jsonl"), evidenceRoot: path.dirname(config.triageStateFile) });
    const next = tools.find(tool => tool.name === "gmail_secretary_backlog_next");
    await assert.rejects(next.execute("id", { mode: "recent" }), /verified set/);
  } finally { globalThis.fetch = original; }
}));

test("delayed search cannot reclassify a processed Gmail ID via a rule or the model", () => withState(async config => {
  const selected = { id: "m1", threadId: "t1", from: "bot@example-ci.test", subject: "test" };
  const labels = ["UNREAD", "Label_425"];
  const run = async ({args}) => {
    if (args.includes("search")) return [selected];
    if (args.includes("labels")) return [{ name: "Secretary/Processed", id: "Label_425" }];
    if (args.includes("thread_state")) return { thread: { messages: [{ id: "m1", labelIds: labels }] } };
    if (args.includes("read_source")) return { ...selected, labels, body: "body" };
    assert.fail("No mutation allowed");
  };
  for (const set of [[], rules]) {
    const result = await nextBacklogMessage(config, "recent", run, {
      scheduled: true, rules: async () => set, hit: () => assert.fail("No new rule hit")
    });
    assert.equal(result.skipped, "already-processed");
    assert.equal(result.message, null);
    assert.deepEqual(result.autoTriaged, []);
  }
  const result = await applyTriage({threadId: "t1", messageId: "m1", category: "Review"}, config, run, {
    scheduled: true, beforeWrite: () => assert.fail("No second journal intent")
  });
  assert.equal(result.skipped, true);
}));

async function withState(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "secretary-rules-"));
  try { return await run({ account: "auto", triageStateFile: path.join(dir, "cursor.json") }); }
  finally { await rm(dir, { recursive: true }); }
}

test("rule-matched mail is labelled without the model; the next message is read in full", () => withState(async (config) => {
  const inbox = [
    { id: "m1", threadId: "t1", from: "CI <bot@example-ci.test>", subject: "Run failed" },
    { id: "m2", threadId: "t2", from: "Friend <friend@home.test>", subject: "Dinner?" },
  ];
  const triaged = [];
  const hits = [];
  const value = await nextBacklogMessage(config, "recent", async ({ args }) => {
    if (args.includes("search")) return { messages: inbox.slice(triaged.length, triaged.length + 1) };
    return { id: "m2", threadId: "t2", body: "Page one", bodyTruncated: true, nextOffset: 20000, totalChars: 30000, sourceHash: "a".repeat(64) };
  }, {
    rules: async () => rules,
    triage: async (params) => { triaged.push(params); return { ok: true, archiveCandidate: true }; },
    hit: async (_config, id) => { hits.push(id); },
  });
  assert.deepEqual(triaged, [{ threadId: "t1", messageId: "m1", category: "FYI" }]);
  assert.deepEqual(hits, ["r1"]);
  assert.equal(value.autoTriaged.length, 1);
  assert.equal(value.message.id, "m2");
  await assert.rejects(assertFullyRead(config, "t2"), /not fully read/);
  await assert.rejects(assertFullyRead(config, "other-thread"), /Read the selected message/);

  await assert.rejects(continueBacklogMessage({ id: "m2", sourceHash: "a".repeat(64), offset: 10 }, config, async () => ({})), /cannot be skipped/);
  const page = await continueBacklogMessage({ id: "m2", sourceHash: "a".repeat(64), offset: 20000 }, config, async ({ stdin }) => {
    assert.equal(JSON.parse(stdin).offset, 20000);
    return { threadId: "t2", body: "Page two", bodyTruncated: false, nextOffset: null, totalChars: 30000, sourceHash: "a".repeat(64), offset: 20000 };
  });
  assert.equal(page.message.body, "Page two");
  assert.equal((await readReading(config)).complete, true);
  await assertFullyRead(config, "t2");
}));

test("a rule match repeated by a lagging search stops instead of looping", () => withState(async (config) => {
  let triages = 0;
  const value = await nextBacklogMessage(config, "recent", async () => ({ messages: [{ id: "m1", threadId: "t1", from: "bot@example-ci.test", subject: "x" }] }), {
    rules: async () => rules,
    triage: async () => { triages += 1; return { ok: true }; },
    hit: async () => {},
  });
  assert.equal(triages, 1);
  assert.equal(value.status, "ruled");
  assert.equal(value.message, null);
}));
