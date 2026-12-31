import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { check, hash, score, command } from "./engine.js";

export function point(value) {
  const x = typeof value === "number" ? [value] : value;
  return Array.isArray(x) &&
    x.length &&
    x.length <= 64 &&
    x.every(Number.isFinite)
    ? x
    : undefined;
}
function validate(bounds, x) {
  check(
    Array.isArray(x) &&
      x.length === bounds.length &&
      x.every((v, i) => {
        const [lo, hi, step] = bounds[i],
          k = (v - lo) / step;
        return (
          Number.isFinite(v) &&
          lo <= v &&
          v <= hi &&
          Math.abs(Math.round(k) - k) < 1e-6
        );
      }),
    "Point outside strategy bounds",
  );
}
export function adapter(v, modelKey, snapshot) {
  check(
    !v["model-format"] || (v.model && v["model-format"] === "grid"),
    "Use --model-format grid with a model",
  );
  if (!v.strategy) {
    check(
      !v.memory &&
        !v["memory-policy"] &&
        !v.bounds &&
        !v.model &&
        !v["model-url"] &&
        !v["allow-remote"],
      "Specify --strategy and --bounds",
    );
    return;
  }
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: v.strategy,
      maxBuffer: 262144,
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  const revision = git("rev-parse", "HEAD");
  check(/^[0-9a-f]{40}$/.test(revision), "Expected a committed strategy");
  // Git's :./ form resolves from the selected directory within a pinned
  // checkout, so a repository can ship more than one solver.
  const source = git("cat-file", "blob", revision + ":./strategy.js");
  const policy = JSON.parse(
    git("cat-file", "blob", revision + ":./challenges/tuning/policy.json"),
  );
  const bounds =
    v.bounds === undefined ? snapshot.c.bounds : JSON.parse(v.bounds);
  check(
    Array.isArray(bounds) &&
      bounds.length > 0 &&
      bounds.length <= 64 &&
      bounds.every(
        (b) =>
          Array.isArray(b) &&
          b.length === 3 &&
          b.every(Number.isFinite) &&
          b[0] < b[1] &&
          b[2] > 0 &&
          Number.isSafeInteger(Math.round((b[1] - b[0]) / b[2])) &&
          Math.abs((b[1] - b[0]) / b[2] - Math.round((b[1] - b[0]) / b[2])) <
            1e-6,
      ),
    "Declare grid bounds on the challenge or supply valid --bounds",
  );
  const original = JSON.parse(snapshot.original);
  validate(bounds, point(original));
  const useModel = v.model || v["model-url"] || v["allow-remote"];
  let model;
  if (useModel) {
    check(v.model && v["model-url"], "Set --model and --model-url together");
    const endpoint = new URL(v["model-url"]);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(
      endpoint.hostname,
    );
    check(
      !endpoint.username &&
        !endpoint.password &&
        !endpoint.search &&
        !endpoint.hash &&
        ((local && ["https:", "http:"].includes(endpoint.protocol)) ||
          (endpoint.protocol === "https:" && v["allow-remote"] === "yes")),
      "Remote models require HTTPS and --allow-remote yes",
    );
    model = {
      url: endpoint.href,
      model: v.model,
      key: modelKey,
      format: v["model-format"],
      allowRemote: v["allow-remote"] === "yes",
    };
  }
  let memory;
  check(!v["memory-policy"] || v.memory, "Set --memory for a memory policy");
  if (v.memory) {
    const name = v["memory-policy"] ?? "recall";
    check(
      ["recall", "coverage", "adaptation"].includes(name),
      "Unknown memory policy",
    );
    const read = (...args) => git("-C", resolve(v.memory), ...args);
    const rev = read("rev-parse", "HEAD");
    check(
      !read("rev-parse", "--show-prefix") && /^[0-9a-f]{40}$/.test(rev),
      "Expected memory checkout root",
    );
    const policy = JSON.parse(
      read("cat-file", "blob", rev + ":challenges/" + name + "/policy.json"),
    );
    memory = {
      source: read("cat-file", "blob", rev + ":memory.js"),
      description: { revision: rev, name, policy },
    };
  }
  const description = {
    digest: hash(JSON.stringify([source, policy])),
    memory: memory?.description,
    revision,
    bounds,
    policy,
    model: model?.model,
    format: model?.format,
    endpoint: model && hash(model.url),
  };
  return {
    description,
    historyLimit: memory ? 64 : 16,
    propose(prompt, deadline) {
      const parent = point(JSON.parse(prompt.parent.candidate));
      validate(bounds, parent);
      const history = prompt.history
        .filter((t) => t.point && Number.isFinite(t.score))
        .map(({ point, score }) => ({ point, score }))
        .filter((t) => {
          try {
            validate(bounds, t.point);
            return true;
          } catch {
            return false;
          }
        });
      const input = {
        version: 1,
        original: point(original),
        policy,
        bounds,
        attempt: prompt.attempt,
        direction: snapshot.c.direction,
        parent,
        history,
        model,
      };
      const dir = mkdtempSync(join(tmpdir(), "aptllm-strategy-"));
      try {
        if (memory) {
          writeFileSync(join(dir, "memory.js"), memory.source);
          const timeout = Math.min(
            3000,
            Math.floor(deadline - performance.now()),
          );
          check(timeout > 0, "No time remaining");
          const indices = JSON.parse(
            execFileSync(process.execPath, ["--no-env-file", "memory.js"], {
              cwd: dir,
              timeout,
              killSignal: "SIGKILL",
              env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
              input: JSON.stringify({
                rows: history,
                direction: input.direction,
                limit: 16,
                policy: memory.description.policy,
              }),
              maxBuffer: 4096,
              stdio: ["pipe", "pipe", "pipe"],
            }),
          );
          check(
            Array.isArray(indices) &&
              indices.length <= 16 &&
              indices.every(
                (n, i) =>
                  Number.isInteger(n) &&
                  n >= 0 &&
                  n < history.length &&
                  (!i || indices[i - 1] < n),
              ),
            "Invalid memory selection",
          );
          input.history = indices.map((i) => history[i]);
        }
        writeFileSync(join(dir, "strategy.js"), source);
        const timeout = Math.min(
          25000,
          Math.floor(deadline - performance.now()),
        );
        check(timeout > 0, "No time remaining");
        let result;
        try {
          result = JSON.parse(
            execFileSync(process.execPath, ["--no-env-file", "strategy.js"], {
              cwd: dir,
              timeout,
              env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
              killSignal: "SIGKILL",
              input: JSON.stringify(input),
              maxBuffer: 16384,
              stdio: ["pipe", "pipe", "pipe"],
            }),
          );
        } catch {
          throw Error("Strategy failed or timed out");
        }
        validate(bounds, result.point);
        return {
          candidate:
            JSON.stringify(
              typeof original === "number" ? result.point[0] : result.point,
            ) + "\n",
          hypothesis: result.hypothesis,
          note: result.method,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

// Only bounded numeric data crosses the replay boundary. Programs come from the verifier's checkout.
export function pack(t, snapshot, challenge) {
  check(
    Number.isFinite(t.score) && t.digest === hash(t.candidate),
    "Expected intact scored attempt",
  );
  check(
    point(JSON.parse(t.candidate)),
    "Reproduction packages support numeric candidates only",
  );
  return {
    version: 1,
    revision: snapshot.revision,
    benchmark: snapshot.benchmark,
    challenge,
    candidate: t.candidate,
    digest: t.digest,
    score: t.score,
  };
}
export function verify(input, snapshot, challenge, seconds, tolerance = 0) {
  check(
    input.version === 1 &&
      input.revision === snapshot.revision &&
      input.benchmark === snapshot.benchmark &&
      input.challenge === challenge,
    "Wrong benchmark or revision",
  );
  check(
    typeof input.candidate === "string" &&
      Buffer.byteLength(input.candidate) <= 4096 &&
      input.digest === hash(input.candidate) &&
      Number.isFinite(input.score) &&
      Number.isFinite(tolerance) &&
      tolerance >= 0,
    "Invalid reproduction package",
  );
  const x = point(JSON.parse(input.candidate)),
    base = point(JSON.parse(snapshot.original));
  check(
    x &&
      base &&
      x.length === base.length &&
      Array.isArray(JSON.parse(input.candidate)) ===
        Array.isArray(JSON.parse(snapshot.original)),
    "Wrong candidate shape",
  );
  const measured = score(
    snapshot.c,
    command(snapshot, input.candidate, performance.now() + seconds * 1000),
  );
  return {
    revision: input.revision,
    benchmark: input.benchmark,
    digest: input.digest,
    expected: input.score,
    measured,
    tolerance,
    matched: Math.abs(measured - input.score) <= tolerance,
  };
}
