import { campaign, draft, prepare } from "./review.js";
import { adapter, pack, verify } from "./adapters.js";
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { Database } from "bun:sqlite";
import { check, load, experiment, journal, hash } from "./engine.js";
import { client, work } from "./hosted.js";

process.umask(0o077);
const token = process.env.APTLLM_TOKEN;
delete process.env.APTLLM_TOKEN;
const modelKey = process.env.APTLLM_MODEL_KEY;
delete process.env.APTLLM_MODEL_KEY;
const {
  positionals: [mode = "run", id],
  values: v,
} = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: Object.fromEntries(
    [
      "repo",
      "review",
      "workspace",
      "project",
      "challenge",
      "evaluations",
      "seconds",
      "jobs",
      "interval",
      "origin",
      "from",
      "out",
      "hours",
      "strategy",
      "memory",
      "memory-policy",
      "bounds",
      "model",
      "model-url",
      "model-format",
      "allow-remote",
      "tolerance",
    ].map((k) => [k, { type: "string" }]),
  ),
});
const root = resolve(v.repo ?? ".");
const address = {
  workspace: v.workspace ?? "local",
  project: v.project ?? "local",
  challenge: v.challenge ?? "default",
};
const origin = v.origin ?? "https://api.aptllm.com";
const snapshot = load(root, address.challenge);
snapshot.strategy = adapter(v, modelKey, snapshot);
if (v.review !== undefined) {
  check(
    v.review === "paired" && ["watch", "once"].includes(mode),
    "Use --review paired with watch or once",
  );
  prepare(snapshot);
  snapshot.paired = true;
}
const scope = hash(
  JSON.stringify([origin, address, snapshot.revision, snapshot.benchmark]),
);
const dir = join(root, ".aptllm");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const store = journal(join(dir, "history.sqlite"));
const print = (x) => console.log(JSON.stringify(x));
function limit(k, d, min, max) {
  const n = Number(v[k] ?? d);
  check(Number.isSafeInteger(n) && n >= min && n <= max, "Invalid --" + k);
  return n;
}
const limits = {
  evaluations: limit("evaluations", 4, 2, 1000),
  seconds: limit("seconds", 90, 1, 3300),
};
let lock;
try {
  if (mode === "pack") {
    check(v.out, "Supply --out PATH");
    writeFileSync(
      v.out,
      JSON.stringify(pack(store.get(scope, id), snapshot, address.challenge)),
      { flag: "wx" },
    );
  } else if (mode === "verify") {
    lock = new Database(join(dir, "worker.sqlite"), { create: true });
    lock.exec("BEGIN EXCLUSIVE");
    const report = verify(
      JSON.parse(readFileSync(id, "utf8")),
      snapshot,
      address.challenge,
      limits.seconds,
      Number(v.tolerance ?? 0),
    );
    print(report);
    if (!report.matched) process.exitCode = 1;
  } else if (mode === "history")
    for (const { candidate, receipt, point, ...t } of store.history(scope))
      print(t);
  else if (mode === "show" || mode === "export") {
    const t = store.get(scope, id);
    if (mode === "export") {
      check(
        v.out && t.candidate !== undefined,
        "Supply --out PATH for a measured attempt",
      );
      writeFileSync(v.out, t.candidate, { flag: "wx" });
    } else
      print({
        ...t,
        report: store.report(t.job),
        review: store.decision(scope, id),
      });
  } else {
    lock = new Database(join(dir, "worker.sqlite"), { create: true });
    lock.exec("BEGIN EXCLUSIVE");
    if (mode === "campaign") {
      check(!v.from && !id, "Campaign starts from repository baseline");
      const { candidate, ...summary } = campaign(
        snapshot,
        store,
        { scope, task: snapshot.c.ideas?.[0] ?? snapshot.c.title, ...limits },
        limit("jobs", 1, 1, 100),
      );
      print(summary);
    } else if (mode === "draft") {
      print(draft(snapshot, store, scope, id, v.out, limits.seconds));
    } else if (mode === "run" || mode === "replay") {
      const from = id || v.from ? store.get(scope, id || v.from) : undefined;
      if (mode === "replay")
        check(from?.candidate !== undefined, "Choose a replayable checkpoint");
      const task = snapshot.c.ideas?.[0] ?? snapshot.c.title;
      const offset = store.prior(scope, task);
      const { candidate, ...summary } = experiment(snapshot, store, {
        scope,
        task,
        offset,
        from,
        ...limits,
        evaluations: mode === "replay" ? 1 : limits.evaluations,
      });
      print(summary);
    } else {
      check(
        ["once", "watch"].includes(mode) && v.workspace && v.project,
        "Use once or watch with --workspace and --project",
      );
      const api = client(origin, token);
      const interval = limit("interval", 30, 5, 300),
        max = limit("jobs", 8, 1, 1000);
      const until = Date.now() + limit("hours", 8, 1, 24) * 3600000;
      let stop = false,
        failures = 0,
        done = 0,
        wake;
      const halt = () => {
        stop = true;
        wake?.();
      };
      process.on("SIGTERM", halt);
      process.on("SIGINT", halt);
      do {
        try {
          const receipt = await work(
            api,
            snapshot,
            store,
            scope,
            address,
            limits,
          );
          print(receipt);
          failures = 0;
          if (receipt.state !== "idle") done++;
          if (receipt.state === "failed" || receipt.state === "blocked") {
            process.exitCode = 1;
            break;
          }
        } catch (e) {
          if (mode !== "watch" || !e.retry) throw e;
          failures++;
          console.error(e.message);
        }
        if (mode !== "watch" || stop || done >= max) break;
        await new Promise((r) => {
          const t = setTimeout(
            r,
            Math.min(
              300000,
              interval * 1000 * 2 ** Math.min(failures, 5),
              until - Date.now(),
            ),
          );
          wake = () => {
            clearTimeout(t);
            r();
          };
        });
      } while (!stop && Date.now() < until);
    }
  }
} finally {
  lock?.close();
  store.close();
}
