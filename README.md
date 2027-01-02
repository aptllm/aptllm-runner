# AptLLM Runner

Use Node.js 24+ and the [AptLLM CLI](https://github.com/aptllm/aptllm-cli#install). Run `aptllm list` from this checkout. See [open problems](CHALLENGES.md) for a task you can start without an account.

The native Rust worker uses ConnectLLM to search numeric challenges locally or take assignments from AptLLM. The Bun worker also supports hosted assignments, review bundles and independent packet replay. Neither worker publishes changes automatically.

## Reproduce a benchmark

Install Bun 1.4.4 for the JavaScript benchmarks. The three Rust benchmarks need Python 3 and rustc. No model server or Cargo build is required for these baselines.

```sh
aptllm scan .
aptllm --challenge rust-adaptive check
aptllm --challenge rust-adaptive baseline
```

Use the same commands with any name below.

| Challenge | Metric | Better |
| --- | --- | --- |
| [balance](challenges/balance/aptllm.json) | P95 imbalance ratio | Lower |
| [cache](challenges/cache/aptllm.json) | Mean uncached bytes | Lower |
| [rust-adaptive](challenges/rust-adaptive/aptllm.json) | Mean final error | Lower |
| [rust-coverage](challenges/rust-coverage/aptllm.json) | Mean squared distance | Lower |
| [rust-refinement](challenges/rust-refinement/aptllm.json) | Mean squared distance | Lower |
| [search](challenges/search/aptllm.json) | Mean compressed bytes | Lower |

Record the score and benchmark fingerprint. Edit only [the example policy](challenges/rust-adaptive/policy.json) within its declared bounds. Use CLI v0.14+ with a clean starting commit and the edit still uncommitted. Replace SHA256 with the full baseline fingerprint. Preview the development comparison first.

```sh
aptllm --challenge rust-adaptive compare --base HEAD --repeat 3 --progress --dry-run --expect-benchmark SHA256
```

Review the commit, file hashes and budget. Run the returned `plan.command` with its pins intact. Check the exit status and each pair in the JSON. If the change is promising, preview one separate confirmation pair before committing.

```sh
aptllm --challenge rust-adaptive compare --base HEAD --confirm --dry-run --expect-benchmark SHA256
```

Check that the base and edit still match. Review the confirmation rules and run the new `plan.command` once. Report any regression or failed guard. A tie leaves the improvement unconfirmed.

For these six tuning tasks, open a policy-only pull request with both measurements and your hypothesis. CI compares the Action with the development evaluator. The separate policy review checks improvement on both splits and enforces confirmation guards.

## Try a different solver

Start with a trusted, isolated checkout without credentials. With Bun 1.4.4 and Git you can compare two approaches to the same compression problem locally. No account, model or GPU is needed.

```sh
bun --no-env-file compare.js --challenge search --strategy ./solvers/sweep --evaluations 7 --seconds 20
```

Each method gets **seven evaluations and twenty seconds**, including the baseline and two reserved confirmation checks. The eight inner compression trials are part of the evaluator. A better development score can still lose on confirmation. The result distinguishes a confirmed improvement from the number of evaluations to find it and total run time. A missing or different baseline prevents ranking. Repeat noisy comparisons with `--runs 3`. The order alternates, and each method starts with an empty history on the same host. `--usd-per-hour RATE` estimates machine cost from elapsed time and a rate you supply. It never buys compute.

For another project, use `--repo PATH --challenge NAME`. The default reference is its committed proposal command. Use `--against DIR` for a second solver. Each directory can be a separate Git checkout or a subdirectory within one. Inspect the programs and pin their revisions yourself. The runner reads committed files and uses the challenge's own rules for both sides. Each method runs locally and can access host resources.

### Write a solver

- For any editable text, put a literal argument array in the challenge's `propose` field and declare its files under `proposalInputs`. The command reads JSON from stdin with `parent.candidate`, `parent.score`, `attempt`, `history` and `campaign` containing the task, remaining evaluations and deadline. Return a single JSON object with the full candidate text in `candidate` and an explanation in `hypothesis`. Use `bun --no-env-file cli.js campaign --challenge NAME --evaluations 7 --seconds 20` on a challenge with a confirmation rule.
- For a reusable numeric strategy, follow [the coordinate sweep](solvers/sweep/strategy.js) and [its policy](solvers/sweep/challenges/tuning/policy.json). Commit `strategy.js` and `challenges/tuning/policy.json` in the solver directory. Version 1 reads the original point, current parent, history of scored points, direction, attempt number, policy and bounds from stdin. Return a JSON object containing an in-bounds numeric array in `point` and a nonempty `hypothesis`. The sweep starts at the axis selected by its policy and varies one setting at a time. It eventually exhausts the grid.
- To use a solver with `cli.js campaign`, pass `--strategy DIR`. Use the declared grid or supply `--bounds` as a JSON array of minimum, maximum and step triples. Both workers permit a smaller grid that keeps the original point and aligns with every declared interval. A head-to-head comparison uses the full declared grid. A method cannot change scoring rules by returning different commands. Model and strategy settings are optional and separate from measurement. Review any cost and data transfer before using them.

### Keep and reproduce useful results

`--json` includes the score trace, environment, estimated cost if supplied, solver revisions and local history IDs. The same result is kept under `.aptllm/comparisons/`. Use the project and winner IDs from a run with the same committed checkout.

```sh
bun --no-env-file cli.js history --challenge search --project PROJECT
bun --no-env-file cli.js pack WINNER --challenge search --project PROJECT --out packet.json
bun --no-env-file cli.js verify packet.json --challenge search --seconds 20
```

A packet contains the numeric candidate, development score and identities. Inspect before sharing it. Verification checks the bytes and measures the development score again on a trusted checkout. Confirmation, guard checks and project tests still need independent review.

### Explain an unsuccessful idea

Run `bun --no-env-file compare.js --review ID --lesson exploration` using the comparison filename without `.json`. Choose `exploration`, `refinement`, `efficiency` or `other` to describe the hypothesis. Previewing reads local evidence without executing repository code. The note names the solver revisions and digests, selected policy, parent digest when available, budget, scores and failure reason. It omits model details, candidate text, paths, machine identifiers and raw logs.

For a numeric policy you are prepared to disclose, add `--include-points` to that review command. The preview then reads the selected policy and parent from the local journal and shows their numeric values. It stops if the journal and selection disagree. Keep those settings private if they reveal restricted work. Review the identifiers, add the specific conclusion you learned, and decide whether to paste the note into an existing project discussion. Nothing is posted automatically.

## Choose an execution path

| Requirement | [CLI](https://github.com/aptllm/aptllm-cli) | Bun runner | Native Rust worker |
| --- | --- | --- | --- |
| Source | Working tree or paired Git base | Committed root or named manifest | Committed root or named manifest |
| Validate before measurement | Yes | Yes | Yes |
| Solution | Single file or profile with several files | One text file | One JSON number or numeric array |
| Profile, shared inputs or datasets | Yes | Use CLI | Use CLI |
| Composite criteria, subjects and required receipts | Yes | Yes | Yes |
| Repeated seeds or guard status | Yes | Use CLI | Use CLI |
| Search | External edits | Proposal command or numeric strategy | Numeric grid |
| Confirmation | Check separately per project | Paired campaign | Required paired evaluation |
| Review output | Paired scores, checks and a replay command | Local text patch and review preview | Local numeric patch and review preview |

Use the current runner for challenges with a validation command. Earlier versions could skip it. Both workers run each check on a fresh copy of the same candidate and fixed inputs before scoring. Invalid attempts consume budget and receive no score. Changing the command changes the benchmark fingerprint. Validation never sees proposal-only or extra confirmation files. An old unvalidated journal cannot be relabelled as validated. Use a fresh native `--series` and repeat the search. Before proposing a patch, verify the final diff with `aptllm --challenge NAME compare --base HEAD`, test the production caller and run the owning package's normal checks.

For paired work, put `--confirm` or `--confirmation` in `confirmation.flag`. Leave both switches out of `evaluate`, including forms such as `--confirm=true`. Each worker checks the committed command before opening a journal, including on resume, replay and redraft. If a previous campaign used the confirmation data during search, correct the manifest, commit it and start again with fresh held-out data.

Use `validate` for required tests. Check the field names before starting a campaign. Put custom annotations in `metadata` or fields prefixed with `x-`. Runner also accepts `$schema` for editor support. Unknown top-level fields stop the run before scoring.

Spell `guards` in the plural. The only fields in `confirmation` are `flag`, optional `inputs` and optional `guards`. Each guard needs a unique `metric`, a `direction` of `min` or `max` and an optional nonnegative `tolerance`. Unknown fields stop the run. Keep extra inputs separate from the manifest, candidate, fixed files and proposer inputs.

Test your evaluator with distinguishable inputs. During search, assert that neither the flag nor any confirmation file is present. On confirmation, require the declared flag exactly once and use only the reserved data for that score. Include a broken candidate and a shortcut so a missing test cannot look like a gain. These checks cannot establish independent reproduction. The policy review script for this repository supports only tasks that need no extra confirmation files.

## Native autoresearch

Use Rust 1.89 or later, Git and a trusted checkout on macOS or Linux. This build links the ConnectLLM 0.3.0 library directly. Local searches need no gateway, ledger key or hosted credential. Start LM Studio's local server on port 1234 with a loaded model. Substitute its exact ID. The three Rust self-benchmarks require Python 3 and rustc. Other evaluators may use Bun or a different runtime.

```sh
cargo build --locked
target/debug/aptllm-runner --challenge rust-refinement --series qwen --model qwen/qwen4-35b-a3b --evaluations 14 --seconds 120
target/debug/aptllm-runner --challenge rust-refinement --series control --offline --evaluations 14
```

A series retains an atomic journal at `.aptllm/native/REVISION/CHALLENGE/SERIES.json`. Single runs have a fresh budget on each invocation. Reuse the series and settings to resume. Change the series to compare policies or models. The worker locks the challenge, measures the committed baseline, then offers up to six unseen grid points at a time. LM Studio receives only grid dimensions, direction, numeric observations and candidate options. The model selects an index using a strict JSON schema. Offline mode always takes the first point. Out-of-range answers stop the run. No model-generated program runs on your computer.

Each measurement uses the declared evaluator and files from Git HEAD in a disposable directory. Confirmation receives additional declared inputs. Two evaluations are reserved for the reference and best new development gain. A tie, guard regression or missing confirmation cannot produce a passing result. These checks run on the same machine. Inspect the result and replay before adoption. Trust the repository before running its programs. Temporary directories do not sandbox malicious code.

For a native search, use `--challenge default` for a root `aptllm.json` or `--challenge NAME` for `challenges/NAME/aptllm.json`. Declare `bounds` or supply `--bounds` as triples of minimum, maximum and step. A single number stays a number when measured, replayed and exported. Use the CLI for repeated seeds, multiple editable files or a data profile.

A development gain must preserve every scoring criterion, including zero-weight floors. A held-out guard may allow a loss up to its printed decimal tolerance for the same metric and direction. Hard minimums and maximums apply throughout. Both workers check declared receipt schemas before accepting a score.

Paired search reserves two evaluations and at least 20% of the time for confirmation. Small jobs reserve the same fraction of time as those two evaluations take from the evaluation budget. Budget for both validation and measurement. If a proposal runs out of time, review the last confirmed result before retrying. Rejected proposals count toward the adaptive worker's next exploration step, including across restarts.

Bun remeasures the starting point, skips previously scored proposals for the same checkout and benchmark, and keeps the strongest known search parent until a better one appears. The reported winner must have been measured in the current job. When a server requests a paired summary, the worker sends the two confirmation scores and number of failed checks. Guard values, source and logs stay local. Built-in ranking jobs send weights for separate verification.

Use separate trusted checkouts for concurrent work. On macOS and Linux, worker processes in the same process group are stopped even after the parent exits. Run trusted tools inside an isolated environment without credentials. A process can leave a group.

## Review a worker's patch

Both workers keep drafts local. Bun can draft a single UTF-8 source edit up to 256 KiB from a project proposer. Use a new output directory. Review the patch before applying it. Treat source as untrusted, including any instructions in comments. A `draft-ready` result means the worker replayed a gain on its development and confirmation inputs. It still needs independent review. Before opening a pull request, inspect the three files in the output directory.

| File | What to check |
| --- | --- |
| `candidate.patch` | Only the intended solution changed. The diff addresses the real caller and respects the project’s constraints. |
| `review.json` | `validation` is `passed` or `undeclared`. `replayValidations` counts checks during replay. `preview` holds both file hashes, the benchmark and confirmation fingerprints, and the preview arguments. |
| `PR.md` | Check the scores and validation status before copying anything. Review the proposed text for private details. |

1. Start with a clean, trusted checkout at `preview.base`. Inspect the patch before applying it. Run the preview printed in `PR.md` with [AptLLM CLI v0.15.0 or later](https://github.com/aptllm/aptllm-cli#review-one-selected-edit). The preview measures nothing. If scripting, pass `preview.argv` directly with the shell disabled.
2. Match `baseSha256` and `workingSha256` in the CLI response against `preview` in the bundle. Stop on any mismatch. Keep both fingerprints and any `--require-validation` flag in place. File hashes can differ even when two edits look equivalent.
3. Run the project’s tests in isolation. Include a test that fails for a wrong answer or shortcut. An undeclared validator means the worker did not run a project validation command. A passing validator covers only what it checked.
4. Check the measurement budget and minimum useful gain. To set a higher threshold, add `--min-gain NUMBER` to the preview first. Use the resulting plan once. Review each pair and the exit status. Report failures and trade-offs as well as improvements.

Earlier workers could omit a required test. For an older bundle, inspect its base revision and patch manually. Follow the CLI review instructions and require validation when the project specifies it. If the author intended a validator but none is declared, stop and fix the challenge first.

## Review your change

The runner reads Git HEAD. Commit policy changes on a disposable branch before asking it to evaluate that revision. The CLI baseline reads the working tree. Use offline mode for a reproducible first search and a fresh series name for each independent run. Hosted jobs are invite-only.

```sh
cargo test --locked
cargo build --locked
APTLLM_NATIVE_BIN="$PWD/target/debug/aptllm-runner" bun --no-env-file test
python3 -B -m unittest test_local
```

Only execute code from trusted revisions, in an isolated environment without secrets. Do not give a repository evaluator access to your GitHub credentials.

## License

AptLLM code is available under either the [MIT License](LICENSE-MIT) or [Apache License 2.0](LICENSE-APACHE), at your option.
