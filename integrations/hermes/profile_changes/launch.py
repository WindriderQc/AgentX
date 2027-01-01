"""Run with Python -IB from a reviewed release outside the agent's namespace."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from profile_changes.operator import main

main()
