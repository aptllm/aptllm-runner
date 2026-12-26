"""Run the committed Rust candidate generator against fixed search tasks."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

task = sys.argv[1]
if task not in ("refinement", "coverage"):
    raise ValueError("Unknown workload")
policy = json.loads(Path(f"challenges/rust-{task}/policy.json").read_text())
if not (isinstance(policy, list) and len(policy) == 2 and all(type(x) is int for x in policy)):
    raise ValueError("Expected [radius, global percent]")
with tempfile.TemporaryDirectory() as tmp:
    binary = Path(tmp) / "menu"
    subprocess.run(["rustc", "--edition=2024", "challenges/menu_bench.rs", "-o", binary], check=True)
    split = "confirm" if "--confirm" in sys.argv else "development"
    score = subprocess.check_output([binary, task, *map(str, policy), split], text=True)
    print(json.dumps({"score": float(score)}))
