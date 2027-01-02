"""Render a self-contained, read-only report for a local runner plan."""

import argparse
from contextlib import closing
from html import escape
import json
import os
from pathlib import Path
import sqlite3
import re
import subprocess

STYLE = """
*{box-sizing:border-box}body{margin:0;background:#10141b;color:#eef4fc;font:15px system-ui}
main{max-width:1500px;padding:4vw;margin:auto}header,article{border:1px solid #303b4b;border-radius:14px;background:#171e29;padding:22px}
h1{font-size:clamp(24px,3vw,40px);margin:10px 0}h2{font-size:19px;margin:10px 0}
small,p{color:#a7b7ce;line-height:1.5}span{color:#84b9ff}b{font-variant-numeric:tabular-nums}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,342px),1fr));gap:16px;margin-top:22px}
strong{float:right;font-size:12px;text-transform:uppercase;color:#ffc188}.passed{color:#63ebbb}
svg{display:block;width:100%;margin:8px 0;background:#111722;border-radius:8px}
a{color:#96c9ff;text-decoration:none}a:hover{text-decoration:underline}summary{cursor:pointer;margin:10px 0}
td,th{text-align:left;padding:3px 9px 3px 0;color:#bccbe0;font:13px ui-monospace,monospace}
"""


def objective(repo, name, review):
    if "direction" in review and "metric" in review:
        if review["direction"] not in ("min", "max") or not isinstance(review["metric"], str):
            raise ValueError("Invalid recorded objective")
        return review
    # Older journals recorded the revision but omitted metric names. The
    # current working tree may point at an entirely different experiment.
    revision = review.get("revision", "")
    if re.fullmatch(r"[a-f0-9]{40}", revision) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,47}", name):
        path = "aptllm.json" if name == "default" else f"challenges/{name}/aptllm.json"
        spec = f"{revision}:{path}"
        def read(*args):
            return subprocess.check_output(["git", "--no-replace-objects", "cat-file", *args, spec],
                                           cwd=repo, timeout=10, stderr=subprocess.DEVNULL,
                                           env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "file"})
        try:
            if 0 < int(read("-s")) <= 1048576:
                config = json.loads(read("blob"))
                if isinstance(config, dict) and config.get("direction") in ("min", "max") and isinstance(config.get("metric"), str):
                    return config
        except (ValueError, OSError, subprocess.SubprocessError):
            pass
    return {"metric": "Original metric unavailable", "direction": "unknown"}


def complete_review(folder, review):
    files = [folder / name for name in ("candidate.patch", "review.json", "PR.md")]
    if folder.is_symlink() or not all(f.is_file() and not f.is_symlink() for f in files):
        return False
    try:
        if files[1].stat().st_size > 262144:
            return False
        packet = json.loads(files[1].read_bytes())
        return packet.get("state") == "passed" and all(
            review.get(k) and packet.get(k) == review[k]
            for k in ("winner", "revision", "benchmark", "digest")
        )
    except (ValueError, OSError, AttributeError):
        return False


def chart(repo, review, direction):
    db = repo / ".aptllm/history.sqlite"
    if not db.exists():
        return ""
    rows = []
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        for job in review["jobs"]:
            result = conn.execute("SELECT body FROM trials WHERE scope=? AND job=? ORDER BY rowid",
                                  (review["scope"], job))
            rows.extend(json.loads(row[0]) for row in result)
    values = [r["score"] for r in rows if r["score"] is not None]
    if not values:
        return ""
    if direction not in ("min", "max"):
        ids = ", ".join(escape(row["id"][:8]) for row in rows)
        return f"<details><summary>Unranked attempts</summary>{ids}</details>"
    low, high = min(values), max(values)
    def y(v):
        fraction = (v-low)/(high-low) if high != low else .5
        return round(10 + 68 * (fraction if direction == "min" else 1-fraction), 2)
    points, dots, table = [], [], []
    best = values[0]
    for i, row in enumerate(rows):
        x = round(10 + i*300/max(1, len(rows)-1), 2)
        value = row["score"]
        label = "invalid" if value is None else f"{value:.6g}"
        if value is not None:
            best = (min if direction == "min" else max)(best, value)
            dots.append(f'<circle cx="{x}" cy="{y(value)}" r="3" fill="#84b9ff"><title>{i+1} · {label}</title></circle>')
        points.append(f"{x},{y(best)}")
        table.append(f'<tr><td>{i+1}</td><td>{label}</td><td>{best:.6g}</td><td>{escape(row["id"][:8])}</td></tr>')
    return (f'<svg viewBox="0 0 320 88" role="img" aria-label="Attempts and best development score">'
            f'<polyline points="{" ".join(points)}" stroke="#63ebbb" stroke-width="2" fill="none"/>{"".join(dots)}</svg>'
            f'<details><summary>{len(rows)} development measurements</summary><table>'
            f'<tr><th>Step</th><th>Score</th><th>Best</th><th>Attempt</th></tr>{"".join(table)}</table></details>')


def render(plan, out):
    tasks = json.loads(plan.read_text())
    cards = []
    completed = passed = proposals = blocked = 0
    models = set()
    for i, task in enumerate(tasks, 1):
        repo = (plan.resolve().parent / task["repo"]).resolve()
        name = task["challenge"]
        path = out / f"{i:02d}.json"
        if not path.exists():
            continue
        data = json.loads(path.read_text())
        if data["repository"] != repo.name or data["challenge"] != name:
            raise ValueError("Plan and report do not match")
        review = data["review"]
        state = review["state"]
        models.add(data["model"])
        if state == "blocked":
            blocked += 1
            cards.append(f'<article><strong>Blocked</strong><small>{escape(repo.name)} / {escape(name)}</small>'
                         f'<h2>{escape(data["reason"])}</h2><a href="{path.name}">Evidence</a></article>')
            continue
        cfg = objective(repo, name, review)
        completed += 1
        proposals += data["validProposals"]
        passed += state == "passed"
        card = (f'<article><strong class="{escape(state)}">{escape(state)}</strong>'
                f'<small>{escape(repo.name)} / {escape(name)}</small><h2>{escape(cfg["metric"])}</h2>'
                f'<small>Development · {escape(cfg["direction"])}</small><br>'
                f'<b>{data["baseline"]:.6g} → {data["best"]:.6g}</b>'
                + chart(repo, review, cfg["direction"]))
        if "candidate" in review:
            a, b = review["baseline"], review["candidate"]
            card += f'<p>Confirmation <b>{a["score"]:.6g} → {b["score"]:.6g}</b>'
            for key, start in a["metrics"].items():
                flag = "†" if key in review["regressions"] else ""
                card += f'<br>{escape(key)}{flag} {start:.5g} → {b["metrics"][key]:.5g}'
            card += "</p>"
        card += f'<a href="{path.name}">Evidence</a>'
        patch = out / f"review-{i:02d}/candidate.patch"
        if state == "passed" and complete_review(patch.parent, review):
            card += f' · <a href="{patch.relative_to(out)}">Patch</a>'
        cards.append(card + "</article>")
    body = f"""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AptLLM · Local research</title><style>{STYLE}</style>
<main><header><span>APTLLM &nbsp; / &nbsp; LOCAL RESEARCH</span><h1>{completed} evaluated · {blocked} blocked · {len(tasks) - completed - blocked} remaining</h1>
<b>{passed} passed confirmation · {proposals} valid proposals in evaluated tasks</b>
<p>{escape(", ".join(sorted(models)))} via ConnectLLM and LM Studio</p>
<small>Blue dots show attempts. The green line tracks the best score across cycles. Higher on the chart is better.
† marks a failed secondary check. Confirmation is local. No changes have been merged by the runner.</small>
</header><section>{''.join(cards)}</section></main></html>"""
    file = out / "index.html"
    staging = out / "index.html.tmp"
    staging.write_text(body)
    staging.replace(file)
    return completed


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    print(render(args.plan, args.out), "completed")
