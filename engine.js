import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { challengeJSON, checkCandidate, checkContract } from "./contract.js";

export const hash = (text) => createHash("sha256").update(text).digest("hex");
export function check(value, message) {
  if (!value) throw Error(message);
}
const safeName = /^[a-z0-9][a-z0-9-]{0,47}$/;
function path(name) {
  check(
    typeof name === "string" &&
      name
        .split("/")
        .every(
          (p) =>
            /^[\w. -]+$/.test(p) &&
            ![".", "..", ".git", ".aptllm", ".nest"].includes(p.toLowerCase()),
        ),
    "Invalid challenge path",
  );
  return name;
}
function fields(items, keys) {
  return items.map((item) =>
    Object.fromEntries(
      keys.filter((k) => item[k] !== undefined).map((k) => [k, item[k]]),
    ),
  );
}
// Match the public GitHub importer's canonical key order.
export function fingerprint(c, files) {
  const h = createHash("sha256").update(
    JSON.stringify([c.solution, c.evaluate, c.direction, c.metric]),
  );
  if (c.validate !== undefined)
    h.update(JSON.stringify({ validate: c.validate }));
  if (c.subjects)
    h.update(
      JSON.stringify({
        subjects: fields(c.subjects, ["kind", "id", "revision"]),
      }),
    );
  if (c.receiptSchema)
    h.update(JSON.stringify({ receiptSchema: c.receiptSchema }));
  if (c.criteria)
    h.update(
      JSON.stringify(
        fields(c.criteria, [
          "name",
          "direction",
          "weight",
          "scale",
          "min",
          "max",
        ]),
      ),
    );
  if (c.seeds) h.update(JSON.stringify(c.seeds));
  for (const p of c.inputs)
    h.update(JSON.stringify([p, files.get(p).length])).update(files.get(p));
  return h.digest("hex");
}
export function load(root, challenge) {
  check(safeName.test(challenge), "Invalid challenge");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      timeout: 10000,
      maxBuffer: 8388608,
      stdio: ["ignore", "pipe", "pipe"],
    });
  check(
    !git("rev-parse", "--show-prefix").toString().trim(),
    "Use a Git checkout root",
  );
  const head = () => git("rev-parse", "HEAD").toString().trim();
  const revision = head();
  const executable = new Set();
  function read(file, sha = revision) {
    check(/^[0-9a-f]{40}$/.test(sha), "Invalid revision");
    const entry = git("ls-tree", sha, "--", path(file)).toString();
    check(
      /^100(644|755) blob /.test(entry),
      "Expected tracked regular file: " + file,
    );
    if (sha === revision && entry.startsWith("100755 ")) executable.add(file);
    return git("cat-file", "blob", sha + ":" + file);
  }
  const manifest = read(
    challenge === "default"
      ? "aptllm.json"
      : "challenges/" + challenge + "/aptllm.json",
  );
  check(manifest.length <= 1048576, "Manifest exceeds 1 MiB");
  const c = challengeJSON(manifest);
  checkContract(c, challenge);
  const proposals = c.proposalInputs ?? [];
  const all = [c.solution, ...c.inputs, ...proposals];
  check(
    all.length === new Set(all.map((p) => path(p).toLowerCase())).size &&
      all.length <= 129,
    "Duplicate paths or too many inputs",
  );
  const files = new Map(all.map((p) => [p, read(p)]));
  check(
    c.inputs.every((p) => files.get(p).length <= 1048576) &&
      c.inputs.reduce((n, p) => n + files.get(p).length, manifest.length) <=
        8388608,
    "Fixed inputs exceed 1 MiB per file or 8 MiB including the manifest",
  );
  const original = files.get(c.solution);
  check(
    original.length <= 262144 &&
      !original.includes(0) &&
      Buffer.from(original.toString()).equals(original),
    "Expected a UTF-8 solution up to 256 KiB",
  );
  check(
    [...files.values()].reduce((n, b) => n + b.length, 0) <= 8388608,
    "Inputs exceed 8 MiB",
  );
  const snapshot = {
    c,
    challenge,
    executable,
    files,
    read,
    head,
    revision,
    benchmark: fingerprint(c, files),
    original: original.toString(),
  };
  checkCandidate(snapshot, snapshot.original);
  return snapshot;
}
export function score(c, data, guards = []) {
  if (c.receiptSchema)
    check(
      typeof data.receipt === "string" &&
        Buffer.byteLength(data.receipt) <= 262144 &&
        JSON.parse(data.receipt).schema === c.receiptSchema,
      "Invalid receipt",
    );
  if (!c.criteria) {
    check(Number.isFinite(data.score), "Invalid score");
    return data.score;
  }
  let total = 0;
  const expected = new Set(c.criteria.map((x) => x.name));
  for (const g of guards) expected.add(g.metric);
  check(
    data.metrics &&
      Object.keys(data.metrics).length === expected.size &&
      [...expected].every((name) => Object.hasOwn(data.metrics, name)),
    "Metric mismatch",
  );
  check(
    c.criteria.some((x) => x.weight > 0),
    "Missing scoring weight",
  );
  for (const x of c.criteria) {
    const n = data.metrics?.[x.name];
    check(
      Number.isFinite(n) &&
        n >= (x.min ?? -Infinity) &&
        n <= (x.max ?? Infinity),
      "Metric failed: " + x.name,
    );
    check(
      ["min", "max"].includes(x.direction) &&
        Number.isFinite(x.weight) &&
        x.weight >= 0 &&
        (x.scale ?? 1) > 0,
      "Invalid criterion",
    );
    if (x.weight)
      total +=
        (((x.direction === c.direction ? 1 : -1) * n) / (x.scale ?? 1)) *
        x.weight;
  }
  check(Number.isFinite(total), "Invalid composite");
  return total;
}
export function holdsCriteria(c, base, current) {
  return (c.criteria ?? []).every(({ name, direction }) =>
    direction === "max"
      ? current?.[name] >= base?.[name]
      : current?.[name] <= base?.[name],
  );
}
// rustup otherwise looks for toolchains under the empty evaluation HOME.
function evaluatorPath(c) {
  if (c.inputs.some((path) => path.endsWith(".rs"))) {
    try {
      const rustc = execFileSync("rustup", ["which", "rustc"], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 3000,
      }).trim();
      if (rustc) return dirname(rustc) + delimiter + process.env.PATH;
    } catch {
      /* A system rustc may already be on PATH. */
    }
  }
  return process.env.PATH;
}
// Keep the staged program and its ordinary child processes in one POSIX
// group. A compiler may outlive a successful parent as well as a timeout.
// This cleans up trusted tools. It cannot isolate an untrusted checkout.
export function runTool(
  program,
  args,
  { cwd, env, timeout, input, maxBuffer },
) {
  const grouped = process.platform !== "win32";
  const stop = performance.now() + timeout;
  const child = Bun.spawnSync([program, ...args], {
    cwd,
    env,
    timeout,
    maxBuffer,
    detached: grouped,
    killSignal: "SIGKILL",
    stdin: input ? Buffer.from(input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (grouped && Number.isSafeInteger(child.pid) && child.pid > 1) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH")
        throw Error("Could not stop the tool's process group");
    }
  }
  check(performance.now() <= stop, "Tool timed out");
  check(
    child.stdout.length <= maxBuffer && child.stderr.length <= maxBuffer,
    "Tool output exceeded limit",
  );
  check(child.success, "Tool exited unsuccessfully");
  return child.stdout;
}

export function command(snapshot, candidate, deadline, prompt) {
  checkCandidate(snapshot, candidate);
  if (!prompt && snapshot.c.validate) {
    try {
      staged(snapshot, candidate, deadline, undefined, true);
    } catch {
      throw Error("Validation failed or timed out. Score withheld.");
    }
  }
  return staged(snapshot, candidate, deadline, prompt, false);
}

// A validator may modify its copy. The evaluator always sees the same original
// bytes in a fresh directory, with the same remaining campaign deadline.
function staged(snapshot, candidate, deadline, prompt, validating) {
  const { c, files } = snapshot;
  const dir = mkdtempSync(join(tmpdir(), "aptllm-"));
  try {
    for (const p of [
      c.solution,
      ...(validating ? (snapshot.validationInputs ?? c.inputs) : c.inputs),
      ...(prompt ? (c.proposalInputs ?? []) : []),
    ]) {
      const dest = join(dir, p);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, p === c.solution ? candidate : files.get(p), {
        flag: "wx",
        mode: snapshot.executable?.has(p) ? 0o700 : 0o600,
      });
    }
    const [program, ...args] = validating
      ? c.validate
      : prompt
        ? c.propose
        : c.evaluate;
    const env = {
      PATH: evaluatorPath(c),
      APTLLM_CHALLENGE: snapshot.challenge ?? "default",
      HOME: dir,
      TMPDIR: dir,
      LANG: "C",
      ...(process.env.PMETAL_BIN ? { PMETAL_BIN: process.env.PMETAL_BIN } : {}),
    };
    const timeout = Math.floor(
      Math.min(c.timeoutMs, deadline - performance.now()),
    );
    check(timeout > 0, "Time budget exhausted");
    const output = runTool(program, args, {
      cwd: dir,
      env,
      timeout,
      maxBuffer: 1048576,
      input: prompt ? JSON.stringify(prompt) : "",
    });
    check(performance.now() <= deadline, "Time budget exhausted");
    if (!validating) return JSON.parse(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export function journal(file) {
  const db = new Database(file, { create: true, strict: true });
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS trials(id TEXT PRIMARY KEY, scope TEXT, job TEXT, body TEXT); CREATE INDEX IF NOT EXISTS by_scope ON trials(scope); CREATE TABLE IF NOT EXISTS reviews(scope TEXT,winner TEXT,body TEXT,PRIMARY KEY(scope,winner)); CREATE TABLE IF NOT EXISTS reports(job TEXT PRIMARY KEY,body TEXT)",
  );
  return {
    close: () => db.close(),
    recent(scope, limit = 16) {
      return db
        .query(
          "SELECT body FROM trials WHERE scope=? ORDER BY rowid DESC LIMIT ?",
        )
        .all(scope, limit)
        .reverse()
        .map((r) => JSON.parse(r.body));
    },
    prior(scope, task) {
      return db
        .query(
          "SELECT coalesce(max(json_extract(body,'$.attempt')),0) n FROM trials WHERE scope=? AND json_extract(body,'$.task')=?",
        )
        .get(scope, task).n;
    },
    // Inspect digests alone. A history can hold large candidates and receipts.
    measured(scope) {
      const digests = new Set();
      for (const row of db
        .query(
          "SELECT json_extract(body,'$.digest') AS digest FROM trials WHERE scope=? AND json_extract(body,'$.score') IS NOT NULL",
        )
        .iterate(scope)) {
        if (row.digest) digests.add(row.digest);
      }
      return digests;
    },
    leader(scope, direction) {
      const order = direction === "max" ? "DESC" : "ASC";
      const r = db
        .query(
          "SELECT body FROM trials WHERE scope=? AND json_extract(body,'$.score') IS NOT NULL ORDER BY json_extract(body,'$.score') " +
            order +
            ", rowid LIMIT 1",
        )
        .get(scope);
      return r && JSON.parse(r.body);
    },
    save(t) {
      db.query("INSERT INTO trials VALUES(?,?,?,?)").run(
        t.id,
        t.scope,
        t.job,
        JSON.stringify(t),
      );
    },
    get(scope, id) {
      const row = db
        .query("SELECT body FROM trials WHERE scope=? AND id=?")
        .get(scope, id);
      check(row, "No such attempt in this scope");
      return JSON.parse(row.body);
    },
    history(scope) {
      return db
        .query("SELECT body FROM trials WHERE scope=? ORDER BY rowid")
        .all(scope)
        .map((r) => JSON.parse(r.body));
    },
    review(evidence) {
      db.query("INSERT INTO reviews VALUES(?,?,?)").run(
        evidence.scope,
        evidence.winner,
        JSON.stringify(evidence),
      );
    },
    decision(scope, id) {
      const row = db
        .query("SELECT body FROM reviews WHERE scope=? AND winner=?")
        .get(scope, id);
      return row && JSON.parse(row.body);
    },
    receipt(job, value) {
      db.query("INSERT OR REPLACE INTO reports VALUES(?,?)").run(
        job,
        JSON.stringify(value),
      );
    },
    report(job) {
      const r = db.query("SELECT body FROM reports WHERE job=?").get(job);
      return r && JSON.parse(r.body);
    },
  };
}
export function experiment(snapshot, store, options) {
  const { c, revision, benchmark } = snapshot;
  const {
    scope,
    job = randomUUID(),
    evaluations,
    seconds,
    task,
    from,
    offset = 0,
    checkpoint,
  } = options;
  const start = performance.now(),
    deadline = start + seconds * 1000;
  let best = null,
    baseline = null,
    baselineMetrics,
    count = 0;
  const incumbent = from ? undefined : store.leader(scope, c.direction);
  const seen = store.measured(scope);
  let validProposals = 0;
  for (let i = 0; i < evaluations && performance.now() < deadline; i++) {
    // History guides every proposal. Only a measurement from this job can
    // become its winner. Always measure the requested starting point afresh.
    const parent =
      i > 0 &&
      incumbent &&
      holdsCriteria(c, baselineMetrics, incumbent.metrics) &&
      (c.direction === "max"
        ? incumbent.score > best.score
        : incumbent.score < best.score)
        ? incumbent
        : (best ?? from);
    let candidate = parent?.candidate ?? snapshot.original;
    const trial = {
      id: randomUUID(),
      scope,
      job,
      revision,
      benchmark,
      parent: parent?.id ?? null,
      checkpoint: checkpoint ?? null,
      task,
      strategy: snapshot.strategy?.description,
      at: new Date().toISOString(),
      attempt: i ? offset + i : 0,
      hypothesis: parent
        ? "Reproduce starting checkpoint"
        : "Repository baseline",
      score: null,
    };
    const at = performance.now();
    try {
      if (i) {
        const prompt = {
          parent: { id: parent.id, candidate, score: parent.score },
          attempt: offset + i,
          campaign: {
            task,
            remainingEvaluations: evaluations - i,
            deadline: Date.now() + Math.floor(deadline - at),
          },
          history: store
            .recent(scope, snapshot.strategy?.historyLimit)
            .map(({ id, score, hypothesis, digest, point }) => ({
              point,
              id,
              score,
              hypothesis,
              digest,
            })),
        };
        const proposal = snapshot.strategy
          ? snapshot.strategy.propose(prompt, deadline)
          : command(snapshot, candidate, deadline, prompt);
        candidate = proposal.candidate;
        check(
          typeof proposal.hypothesis === "string" && proposal.hypothesis.trim(),
          "Missing hypothesis",
        );
        trial.hypothesis = proposal.hypothesis.slice(0, 2000);
        if (typeof proposal.note === "string")
          trial.note = proposal.note.slice(0, 4000);
      }
      checkCandidate(snapshot, candidate);
      trial.candidate = candidate;
      trial.digest = hash(candidate);
      try {
        const raw = JSON.parse(candidate),
          values = typeof raw === "number" ? [raw] : raw;
        if (
          Array.isArray(values) &&
          values.length > 0 &&
          values.length <= 64 &&
          values.every(Number.isFinite)
        )
          trial.point = values;
      } catch {
        /* Free-form solutions are excluded from numeric memory. */
      }
      if (i) check(!seen.has(trial.digest), "Duplicate candidate");
      seen.add(trial.digest);
      const result = command(snapshot, candidate, deadline);
      trial.metrics = result.metrics;
      trial.receipt = result.receipt;
      trial.score = score(c, result);
      if (!i) baselineMetrics = trial.metrics;
      if (i) {
        check(
          holdsCriteria(c, baselineMetrics, trial.metrics),
          "Development criterion regressed",
        );
        validProposals++;
      }
      if (i === 0 && options.expected !== undefined)
        check(trial.score === options.expected, "Checkpoint score changed");
    } catch (e) {
      trial.error =
        e.code ??
        (e instanceof SyntaxError
          ? "Invalid JSON"
          : e.message.split("\n")[0].slice(0, 180));
      trial.score = null;
    }
    trial.ms = Math.ceil(performance.now() - at);
    trial.accepted =
      trial.score !== null &&
      (!best ||
        (c.direction === "max"
          ? trial.score > best.score
          : trial.score < best.score));
    if (trial.accepted) best = trial;
    trial.best = best?.score ?? null;
    store.save(trial);
    count++;
    if (!i) {
      check(best, "Baseline failed: " + trial.error);
      baseline = best.score;
    }
  }
  check(best, "No completed measurements");
  return {
    job,
    evaluations: count,
    elapsedMs: Math.ceil(performance.now() - start),
    baseline,
    best: best.score,
    validProposals,
    winner: best.id,
    candidate: best.candidate,
  };
}
