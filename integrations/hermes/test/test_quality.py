from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import quality

ROW = dict(case='lookup',channel='voice',verified=True,privacy=True,consent=True,tools=1,
           effects=1,expectedEffects=1,approvals=1,retries=0,firstAudioMs=10)


class Quality(unittest.TestCase):
    def test_fail_on_unverified_outcome_privacy_consent_or_duplicate_effect(self):
        for bad in ({'verified':False},{'privacy':False},{'consent':False},{'effects':2},{'effects':0}):
            self.assertFalse(quality.summarize({}, [{**ROW, **bad}])['passed'])
        with self.assertRaises(ValueError):
            quality.measured([{**ROW,'prompt':'private'}])

    def test_comparable_cases_and_sample_threshold(self):
        base = quality.summarize({}, [ROW]*20)
        self.assertNotIn('firstAudioMs', quality.measured([ROW]*19)['lookup/voice'])
        after = quality.summarize({}, [{**ROW, 'firstAudioMs':i} for i in range(1,21)], base)
        self.assertEqual(after['delta']['lookup/voice']['firstAudioMs.p95'],9)
        with self.assertRaises(ValueError):
            quality.summarize({},[ROW],base)
        with self.assertRaises(ValueError):
            quality.summarize({},[{**ROW,'case':'other'}]*20,base)
