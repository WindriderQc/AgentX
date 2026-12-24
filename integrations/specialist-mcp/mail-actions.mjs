import { isDeepStrictEqual } from 'node:util';
import {
  buildOrganizeCommand, buildReadCommand, evidenceArgs, mutateBase, runGog, settings
} from '../openclaw/gmail-secretary/lib/gmail.js';
import { normalizeLabels, sensitiveLabels } from '../openclaw/gmail-secretary/lib/labels.js';

// Only expose these through a host that confirms the complete request before execution.
const invalid = () => new Error('Invalid Gmail action or unsupported label.');
const unverified = () => new Error('Gmail change not confirmed. Check the mailbox before retrying.');
const field = (maxLength, pattern) => ({ type: 'string', minLength: 1, maxLength, pattern: pattern.source });
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const draftSchema = schema({
  to: field(254, /^[A-Za-z0-9_+%][A-Za-z0-9_+%-]*(?:\.[A-Za-z0-9_+%-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/),
  // Keep schema patterns compatible with Python as well as JavaScript.
  subject: field(200, /^(?![\s-])(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/),
  body: field(16000, /^(?!\s*-(?:-|[A-Za-z](?:\s|=|$)))(?=[\s\S]*\S)(?:[^\u0000-\u001f\u007f-\u009f\u2028\u2029]|\r?\n|\t)+$/)
});
const labelSchema = schema({
  threadId: field(32, /^[0-9a-f]{8,32}$/),
  label: field(64, /^(?!.* $)[A-Za-zÀ-ÖØ-öø-ÿŒœŸ][A-Za-zÀ-ÖØ-öø-ÿŒœŸ0-9 -]*$/)
});

// Take one snapshot, rejecting inherited, hidden, accessor and surplus arguments
// even when called directly outside the host's JSON Schema validator.
function input(args, { required, properties }) {
  if (!args || typeof args !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(args))
      || Reflect.ownKeys(args).length !== required.length) throw invalid();
  const result = {};
  for (const key of required) {
    const own = Object.getOwnPropertyDescriptor(args, key);
    const { pattern, maxLength } = properties[key];
    if (!own?.enumerable || typeof own.value !== 'string' || Array.from(own.value).length > maxLength
        || /[\p{Cf}\p{Cs}]/u.test(own.value) || !new RegExp(pattern, 'u').test(own.value)) throw invalid();
    result[key] = own.value;
  }
  return result;
}

function userLabelId(response, label) {
  const rows = Array.isArray(response) ? response : response?.labels;
  if (!Array.isArray(rows)) throw unverified();
  const matches = rows.filter(row => typeof row?.name === 'string'
    && row.name.normalize('NFKC').toLowerCase() === label.toLowerCase());
  const [match] = matches;
  if (matches.length !== 1 || match.name !== label || match.type !== 'user'
      || typeof match.id !== 'string' || !/^Label_[A-Za-z0-9_-]+$/.test(match.id)
      || rows.filter(row => row?.id === match.id).length !== 1) throw unverified();
  return match.id;
}

function threadLabels(response, threadId) {
  const { id, messages } = response?.thread ?? {};
  if ((id !== undefined && id !== threadId) || !Array.isArray(messages) || !messages.length) throw unverified();
  const byMessage = new Map();
  for (const message of messages) {
    const { id, labelIds } = message ?? {};
    if (typeof id !== 'string' || !id || byMessage.has(id) || !Array.isArray(labelIds)
        || labelIds.some(value => typeof value !== 'string' || !value || /^(drafts?|spam|trash)$/i.test(value))) throw unverified();
    byMessage.set(id, new Set(labelIds));
  }
  return byMessage;
}

export function createMailActions({ config, run = runGog } = {}) {
  const native = settings(config);
  async function invoke(command) {
    let response;
    try { response = await run(command, native); }
    catch { throw unverified(); }
    if (!response || response.error || response.ok === false || response.success === false) throw unverified();
    return response;
  }

  return [{
    name: 'gmail_create_draft',
    description: 'Create one unsent plain-text Gmail draft for one email address after confirmation. No CC, BCC, HTML or attachments. Never retry an uncertain result automatically.',
    inputSchema: draftSchema,
    async execute(args) {
      const { to, subject, body } = input(args, draftSchema);
      // Fixed flags only. Keep the exact confirmed body on stdin, including line endings.
      const response = await invoke({
        args: [...mutateBase(native, 'gmail.drafts.create'), 'gmail', 'drafts', 'create',
          '--to=' + to, '--subject=' + subject, '--body-file=-'],
        stdin: body
      });
      const draftId = response.draftId ?? response.draft?.id ?? response.id;
      if (response.sent || (Array.isArray(response.message?.labelIds) && response.message.labelIds.includes('SENT'))
          || typeof draftId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,255}$/.test(draftId)) throw unverified();
      return { draftId };
    }
  }, {
    name: 'gmail_label_thread',
    description: 'After confirmation, add one existing, simple user label by exact name to one Gmail thread. No system labels, label IDs, nested labels, triage markers, removal or archiving.',
    inputSchema: labelSchema,
    async execute(args) {
      const { threadId, label } = input(args, labelSchema);
      const [canonical] = normalizeLabels([label]);
      if (label.normalize('NFKC') !== label || sensitiveLabels({ addLabels: [label] })
          || /^(inbox|sent|drafts?|unread|starred|important|chat|processed|secretary)$/i.test(canonical)) throw invalid();

      const resolveLabel = async () => userLabelId(await invoke(buildReadCommand({ kind: 'labels' }, native)), label);
      const readThread = async () => threadLabels(await invoke({
        program: 'python3', args: [...evidenceArgs('thread_state', native), threadId], timeoutMs: 125000
      }), threadId);

      const labelId = await resolveLabel();
      const expected = await readThread();
      const proof = { threadId, label, messageCount: expected.size };
      if ([...expected.values()].every(labels => labels.has(labelId))) return proof;

      for (const labels of expected.values()) labels.add(labelId);
      await invoke(buildOrganizeCommand({ action: 'label_threads', ids: [threadId], addLabels: [label] }, native));
      // An exit code alone cannot confirm the label or preservation of other state.
      if (await resolveLabel() !== labelId || !isDeepStrictEqual(await readThread(), expected)) throw unverified();
      return proof;
    }
  }];
}
