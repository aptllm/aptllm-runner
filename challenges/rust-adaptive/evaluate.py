"""Score the same progress controller the native worker uses."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path("challenges/rust-adaptive")
params = json.loads((root / "policy.json").read_text())
limits = [(1, 100), (0, 100), (1, 100), (0, 100), (1, 12)]
if not (isinstance(params, list) and len(params) == len(limits) and all(
    type(n) is int and lo <= n <= hi for n, (lo, hi) in zip(params, limits)
)):
    raise ValueError("Invalid adaptive policy")
with tempfile.TemporaryDirectory() as tmp:
    binary = Path(tmp) / "bench"
    subprocess.run(["rustc", "--edition=2024", str(root / "bench.rs"), "-o", binary], check=True)
    split = "1000000" if "--confirm" in sys.argv else "0"
    smooth, plateau = map(float, subprocess.check_output([binary, *map(str, params), split], text=True).split())
    print(json.dumps({"score": (smooth + plateau) / 2, "metrics": {"smooth": smooth, "plateau": plateau}}))
