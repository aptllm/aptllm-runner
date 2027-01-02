import { campaign } from "./review.js";
import { randomUUID } from "node:crypto";
import { check, hash, experiment } from "./engine.js";

export function client(origin, token) {
  const u = new URL(origin);
  check(
    u.origin === origin &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && u.hostname === "127.0.0.1")) &&
      token,
    "Set a bare HTTPS origin and APTLLM_TOKEN",
  );
  return async (method, args) => {
    let r;
    try {
      r = await fetch(origin + "/v1/" + method, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify(args),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw Object.assign(Error("Network unavailable"), { retry: true });
    }
    if (!r.ok)
      throw Object.assign(Error(method + " HTTP " + r.status), {
        retry: r.status === 429 || r.status >= 500,
      });
    return r.json();
  };
}
function weights(text) {
  const w = JSON.parse(text);
  check(
    Array.isArray(w) &&
      w.length === 4 &&
      w.every((x) => Number.isFinite(x) && x >= 0 && x <= 10),
    "Invalid numeric checkpoint",
  );
  return w;
}

export async function work(api, snapshot, store, scope, address, limits) {
  const { revision, benchmark, c } = snapshot;
  const target = { ...address, benchmark },
    active = { ...target, revision };
  check(snapshot.head() === revision, "Checkout revision changed");
  const { assignment: j, acceptsConfirmation } = await api("runner_claim", {
    ...active,
    ...limits,
  });
  if (!j) return { state: "idle" };
  const { id, lease, checkpoint, evaluations, seconds, numeric } = j;
  check(
    Number.isSafeInteger(evaluations) &&
      evaluations >= 2 &&
      evaluations <= limits.evaluations &&
      Number.isSafeInteger(seconds) &&
      seconds >= 1 &&
      seconds <= limits.seconds &&
      Date.now() < j.expires,
    "Unexpected assignment",
  );
  let held,
    result = { state: "blocked" },
    winner,
    review,
    reason;
  try {
    const context = await api("context", address);
    check(
      context.github?.revision === revision && context.benchmark === benchmark,
      "Stale context",
    );
    const brief = await api("brief", target);
    check(
      brief.solution === c.solution && brief.revision === revision,
      "Stale brief",
    );
    const idea = brief.recommendation?.claim?.idea;
    const task = context.ideas.find((i) => i.id === idea)?.task;
    check(
      task && hash(task.toLowerCase().trim().replace(/\s+/g, " ")) === idea,
      "No available idea",
    );
    const isNumeric = !!c.volunteer && !c.criteria && c.direction === "max";
    check(numeric === isNumeric, "Scoring mode mismatch");
    let from, expected;
    if (checkpoint) {
      const {
        items: [entry],
      } = await api("history", { ...active, checkpoint, limit: 1 });
      const v = entry?.pullRequest?.verification;
      check(
        numeric &&
          v &&
          entry.checkpoint === checkpoint &&
          entry.revision === revision &&
          entry.benchmark === benchmark &&
          entry.repositoryId === context.github.repositoryId,
        "Unverified checkpoint",
      );
      const candidate = JSON.stringify(
        weights(snapshot.read(c.solution, entry.pullRequest.head).toString()),
      );
      check(hash(candidate) === v.weightsDigest, "Checkpoint mismatch");
      from = { candidate };
      expected = v.score;
    }
    const reservation = { ...target, idea, run: randomUUID() };
    await api("claim", {
      ...reservation,
      assignment: { id, lease },
      minutes: Math.ceil((seconds + 120) / 60),
    });
    held = reservation;
    result = { state: "failed" };
    const offset = store.prior(scope, task);
    const r = (snapshot.paired ? campaign : experiment)(snapshot, store, {
      job: id,
      scope,
      task,
      evaluations,
      seconds,
      from,
      expected,
      checkpoint,
      offset,
    });
    check(r.validProposals > 0, "No valid proposal");
    const candidate = numeric ? weights(r.candidate) : undefined;
    winner = r.winner;
    review = r.review;
    result = {
      state: "completed",
      evaluations: r.evaluations,
      elapsedMs: r.elapsedMs,
      baseline: r.baseline,
      best: r.best,
      weights: candidate,
    };
    // No guard names, metric values, journal paths or candidate contents.
    if (!numeric && acceptsConfirmation === true && review?.candidate) {
      result.reportedConfirmation = {
        reference: review.baseline.score,
        score: review.candidate.score,
        failedGuards: review.regressions.length,
      };
    }
  } catch (e) {
    reason = e.message.slice(0, 150);
  } finally {
    if (held)
      await api("release", held).catch(() =>
        console.error("Reservation will expire"),
      );
  }
  const send = () => api("runner_report", { ...active, id, lease, result });
  const receipt = await send().catch((e) => {
    if (!e.retry) throw e;
    return send();
  });
  check(receipt?.state === result.state, "Mismatched report receipt");
  if (result.reportedConfirmation) {
    for (const [name, value] of Object.entries(result.reportedConfirmation))
      check(
        receipt.reportedConfirmation?.[name] === value,
        "Mismatched confirmation receipt",
      );
  }
  store.receipt(id, receipt);
  return { id, winner, reason, review, ...receipt };
}
