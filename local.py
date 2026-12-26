"""Run a finite, local-only portfolio through ConnectLLM and a loaded LM Studio model."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from report import render


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


HERE = Path(__file__).resolve().parent
STUDIO = "http://127.0.0.1:1234"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def loaded(model):
    with HTTP.open(STUDIO + "/api/v1/models", timeout=4) as response:
        models = json.load(response)["models"]
    if not any(i["id"] == model for m in models for i in m.get("loaded_instances", [])):
        raise RuntimeError("Select an already loaded LM Studio instance")


def gateway(binary, root, port, log):
    config = root / "gateway.toml"
    config.write_text(f'''bind = "127.0.0.1:{port}"
ledger_path = "run.sqlite"
upstream_timeout_secs = 19
[[endpoints]]
id = "studio"
protocol = "openai_chat"
base_url = "{STUDIO}/v1"
local = true
billable = false
''')
    # A fresh key only exists in the gateway process environment. Never reuse its ledger.
    return subprocess.Popen([binary, "serve", "--config", str(config)], cwd=root,
                            env={"PATH": os.environ["PATH"], "HOME": str(root),
                                 "CONNECTLLM_LEDGER_KEY": secrets.token_hex(32)},
                            stdout=log, stderr=subprocess.STDOUT)


class NoProposals(RuntimeError):
    pass


def execute(base, command, timeout):
    env = {"PATH": os.environ["PATH"], "HOME": str(base), "LANG": "C"}
    child = subprocess.Popen(command, env=env, cwd=base, stdout=subprocess.PIPE,
                             text=True, stderr=subprocess.PIPE, start_new_session=True)
    try:
        stdout, stderr = child.communicate(timeout=timeout)
        if child.returncode:
            if "error: No valid proposals in cycle" in stderr:
                raise NoProposals()
            raise RuntimeError("Runner stopped. Inspect local history for failed proposals.")
        return json.loads(stdout)
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()


def identity(args, plan):
    def head(path):
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=path,
                                       text=True, timeout=10).strip()

    targets = {task["repo"] for task in plan}
    return {
        "model": args.model,
        "plan": hashlib.sha256(args.plan.read_bytes()).hexdigest(),
        "checkouts": {repo: head(args.plan.resolve().parent / repo) for repo in targets},
        "strategy": head(args.strategy),
        "memory": head(args.memory) if args.memory else None,
        "runner": head(HERE),
        "evaluations": args.evaluations,
        "seconds": args.seconds,
    }


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(path)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path, help="JSON array of repo, challenge and bounds")
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--gateway", default="connectllm")
    parser.add_argument("--strategy", type=Path, required=True)
    parser.add_argument("--memory", type=Path)
    parser.add_argument("--pause", type=int, default=15)
    parser.add_argument("--evaluations", type=int, default=14)
    parser.add_argument("--seconds", type=int, default=180)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    binary = shutil.which(args.gateway)
    if not binary or not shutil.which("bun"):
        parser.error("Install connectllm-cli and Bun or provide --gateway PATH")
    plan = json.loads(args.plan.read_text())
    if not (1 <= len(plan) <= 32 and 6 <= args.evaluations <= 100 and
            10 <= args.seconds <= 900 and 0 <= args.pause <= 300):
        parser.error("Use 1–32 tasks, 6–100 evaluations, 10–900 seconds and 0–300s pause")
    loaded(args.model)
    out = args.out.resolve()
    pins = identity(args, plan)
    stamp = out / "run.json"
    if args.resume:
        if json.loads(stamp.read_text()) != pins:
            parser.error("Resume with the original plan, revisions, model and budget")
    else:
        out.mkdir(mode=0o700)
        save(stamp, pins)

    print("Results", out, flush=True)
    print("Create", out / "STOP", "to stop between challenges", flush=True)
    with tempfile.TemporaryDirectory() as temp, (out / "gateway.log").open("a") as log:
        root = Path(temp)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        server = gateway(str(Path(binary).resolve()), root, port, log)
        try:
            for _ in range(100):
                if server.poll() is not None:
                    raise RuntimeError("ConnectLLM failed to start. See gateway.log")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=.2):
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("Gateway start timeout")
            ran = False
            for index, task in enumerate(plan, 1):
                path = out / f"{index:02d}.json"
                if args.resume and path.exists():
                    continue
                if ran:
                    time.sleep(args.pause)
                if (out / "STOP").exists():
                    print("Stopped before next task", flush=True)
                    break
                if server.poll() is not None:
                    raise RuntimeError("Gateway stopped")
                if pins != identity(args, plan):
                    raise RuntimeError("Checkout or plan changed while running")
                loaded(args.model)
                repo = (args.plan.resolve().parent / task["repo"]).resolve(strict=True)
                target = ["bun", "--no-env-file", str(HERE / "cli.js")]
                scope = ["--repo", str(repo), "--challenge", task["challenge"]]
                command = target + ["campaign", *scope, "--jobs", "2",
                    "--evaluations", str(args.evaluations), "--seconds", str(args.seconds),
                    "--strategy", str(args.strategy.resolve()), "--bounds", json.dumps(task["bounds"]),
                    "--model", args.model, "--model-format", "grid",
                    "--model-url", f"http://127.0.0.1:{port}/v1/chat/completions"]
                if args.memory:
                    command.extend(["--memory", str(args.memory.resolve()), "--memory-policy", "coverage"])
                print(index, repo.name, task["challenge"], "started", flush=True)
                ran = True
                try:
                    result = execute(root, command, args.seconds + 10)
                except NoProposals:
                    result = {"review": {"state": "blocked"}, "reason": "No valid proposals in cycle"}
                result.update(model=args.model, repository=repo.name, challenge=task["challenge"])
                if result["review"]["state"] == "blocked":
                    save(path, result)
                    print(index, "blocked", result["reason"], flush=True)
                    render(args.plan, out)
                    continue
                decision = result["review"]["state"]
                print(index, result["validProposals"], "valid proposals", result["baseline"],
                      "->", result["best"], decision, flush=True)
                if decision == "passed":
                    packet = out / f"review-{index:02d}"
                    execute(root, target + ["draft", result["winner"], *scope,
                            "--out", str(packet), "--seconds", "60"], 70)
                    subprocess.run(["git", "apply", "--check", str(packet / "candidate.patch")],
                                   cwd=repo, check=True, timeout=10)
                save(path, result)
                render(args.plan, out)
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    main()
