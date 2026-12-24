from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ranking_operator as op

CPU = 'http://cpu.invalid:11435'
GPU = 'http://gpu.invalid:11434'
JOB = dict(hosts=[CPU], resourceIds=['a'], topologyHash='current')
ACTIVE = '/api/nerve-center/runtime-coordination/active'


class HostSnapshotTest(unittest.TestCase):
    def setUp(self):
        self.runtime = dict(
            maintenance=None, drain=None, coreWriters=[],
            physicalResources=dict(configurationValid=True, mappingChangeBlocked=False),
            hostControls=[dict(active=False, hostnames=['cpu.invalid'])],
            workloads=[dict(batchId='remote', hosts=[GPU], resourceIds=['b'])],
            inferences=[dict(host=GPU, resourceIds=['b'], active=True)])
        self.entry = dict(hostUrl=CPU, pinnedModels=[dict(model='resident', contextSize=4096)],
                          live=dict(online=True, allPinnedLoaded=True,
                                    runningModels=[dict(name='resident', contextLength=4096)]))
        self.api = {op.PINS: [self.entry], ACTIVE: self.runtime,
                    op.API+'batches/active': [{'_id': 'remote'}]}

    def clear(self, job=JOB):
        cfg = dict(pins={CPU: [dict(model='resident', contextSize=4096, autoRestore=None,
                                    keepAlive=None, draftNumPredict=None)]})
        return op.snapshot(cfg, self.api.__getitem__, [CPU], host_job=job)['clear']

    def test_opt_in_allows_only_identified_remote_batches(self):
        self.assertFalse(self.clear(None))
        self.assertTrue(self.clear())
        self.api[op.API+'batches/active'].append({'_id': 'unknown'})
        self.assertFalse(self.clear())

    def test_require_matching_queue_topology(self):
        for change in (dict(hosts=[GPU]), dict(resourceIds=None), dict(topologyHash=None)):
            with self.assertRaises(ValueError):
                self.clear(dict(JOB, **change))

    def test_same_machine_alias_and_unknown(self):
        for item in (dict(host=CPU), dict(host='http://cpu.invalid:11434'),
                     dict(resourceIds=['a'], quarantined=True), dict(host=None), dict(resourceIds=None)):
            self.runtime['inferences'] = [dict(dict(host=GPU, resourceIds=['b']), **item)]
            self.assertFalse(self.clear())
        self.runtime['inferences'] = []
        self.runtime['workloads'][0]['resourceIds'] = ['a']
        self.assertFalse(self.clear())

    def test_host_control_and_play(self):
        control = dict(active=True, hosts=[GPU], hostnames=['gpu.invalid'], resourceIds=['b'])
        self.runtime['hostControls'].append(control)
        self.assertTrue(self.clear())
        control.update(resourceIds=['a'])
        self.assertFalse(self.clear())
        control.update(active=False)
        self.assertTrue(self.clear())

    def test_global_fences_pins_and_claims_remain_required(self):
        for name in ('maintenance', 'drain', 'coreWriters'):
            self.runtime[name] = ['busy']
            self.assertFalse(self.clear())
            self.runtime[name] = None
        self.runtime['physicalResources']['mappingChangeBlocked'] = True
        self.assertFalse(self.clear())
        self.runtime['physicalResources']['mappingChangeBlocked'] = False
        self.entry['benchmarkClaim'] = dict(batchId='claim')
        self.assertFalse(self.clear())
        self.entry.pop('benchmarkClaim')
        self.entry['live']['runningModels'][0]['contextLength'] = 1024
        self.assertFalse(self.clear())
