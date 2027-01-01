import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import tool_trace as trace


class TraceTest(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript("""
          CREATE TABLE sessions(id, source, session_key);
          CREATE TABLE messages(session_id, id, role, tool_name, tool_call_id, observed, effect_disposition, active);
        """)
        for i, channel in enumerate(['api_server','api_server','telegram','tui']):
            db.execute('insert into sessions values(?,?,?)', (i, channel, f'private-{i}'))
            for row in [(i, i*2, 'user', None, None, None, None, 1),
                        (i, i*2+1, 'tool', 'lookup', f'private-id-{i}', 1, None, 1)]:
                db.execute('insert into messages values(?,?,?,?,?,?,?,?)', row)
        self.rows = list(trace.project(db, 'personal'))

    def test_native_channel_binding_and_receipt(self):
        # The real transport projection and the read-only journal share an identity.
        script = """
const {traceTool} = require('./core/src/services/conversations/hermesToolTrace');
const rows = ['text','voice'].map((channel, i) => {
  const state = {channel, runId:'run_fixture', turnId:'turn', sessionKey:'private-'+i};
  const event = {event:'tool.started', run_id:state.runId, tool:'lookup', tool_call_id:'private-id-'+i,
                 input:'private input', output:'private result', caller:'admin'};
  if (traceTool(state,'hermes/personal',{...event,run_id:'other'})!==state) throw Error('mismatch');
  let start = traceTool(state, 'hermes/personal', event);
  if (start.toolTrace[0].outcome !== 'attempted') throw Error('missing attempt');
  return traceTool(start,'hermes/personal',{...event,event:i?'tool.failed':'tool.completed'}).toolTrace[0];
});
console.log(JSON.stringify(rows));
"""
        core = json.loads(subprocess.check_output(['node','-e',script],cwd=ROOT.parents[1]))
        result = list(trace.reconcile(self.rows, core))
        self.assertEqual([row['channel'] for row in result], ['text', 'voice', 'telegram', 'terminal'])
        self.assertEqual(result[1]['outcome'], 'failed')
        self.assertFalse(any(row['outcome']=='confirmed' for row in result))
        effects = [{**row, 'receipt':trace.fingerprint(i), 'outcome':status}
                   for i, (row, status) in enumerate(zip(result,['confirmed','failed','refused','confirmed']))]
        verified = list(trace.reconcile(self.rows, core, effects))
        self.assertEqual([r['outcome'] for r in verified], ['confirmed','failed','refused','confirmed'])
        self.assertNotIn('private', json.dumps([core, verified]))
        effects[0]['channel']='telegram'
        self.assertEqual(next(trace.reconcile(self.rows, core, effects))['outcome'],'conflict')

    def test_ambiguity_and_unverified_effect(self):
        self.assertEqual(next(trace.reconcile(self.rows))['channel'],'api')
        self.assertEqual(next(trace.reconcile(self.rows*2))['outcome'],'conflict')
        wrong = dict(self.rows[2], outcome='confirmed', receipt='unsafe', caller='owner')
        self.assertEqual(list(trace.reconcile(self.rows,effects=[wrong]))[2]['outcome'],'conflict')
        op = trace.operator(dict(contract='agentx.maintenance-action/v1', action='lease', startedAt='a',
                                 finishedAt='b', actor='sensitive', outcome='completed'))
        self.assertEqual((op['actor'],op['outcome']),('operator','returned'))
        self.assertNotIn('sensitive',str(op))
