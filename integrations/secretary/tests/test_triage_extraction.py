"""Only a complete tool-free turn may reject a malformed response as settled."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "secretary_turn", Path(__file__).resolve().parents[2] / "secretary-triage" / "hermes_turn.py")
helper = importlib.util.module_from_spec(SPEC)
with patch.dict('sys.modules', hermes_yaml=object()):
    SPEC.loader.exec_module(helper)


class ExtractionTests(unittest.TestCase):
    def test_rejected_format_is_distinct_from_lost_or_ambiguous_turn(self):
        reply = dict(completed=True, api_calls=1, turn_exit_reason="text_response(finish_reason=stop)",
                     messages=[{"role": "assistant"}], final_response='{"ok":true}')
        self.assertEqual(helper.extract(reply), {"ok": True})
        for value in ('', 'not JSON', '[]', '{"a":1,"a":2}'):
            self.assertIsNone(helper.extract({**reply, "final_response": value}))
        for bad in (dict(failed=True), dict(api_calls=2), dict(completed=False), dict(error='timeout'),
                    dict(turn_exit_reason='other'), dict(messages=[{"role": "tool"}]), dict(response_reused=True)):
            with self.assertRaises(ValueError):
                helper.extract({**reply, "final_response": 'invalid', **bad})
