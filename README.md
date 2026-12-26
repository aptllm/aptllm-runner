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

Record the score and benchmark fingerprint. Edit only [the example policy](challenges/rust-adaptive/policy.json) within its declared bounds and repeat the baseline. Compare matching fingerprints. To confirm a promising change, run the following command on both the original and edited revisions.

```sh
python3 -I -B challenges/rust-adaptive/evaluate.py --confirm
```

Open a policy-only pull request with both measurements and your hypothesis. CI compares the Action with the development evaluator. The separate policy review checks improvement on both splits and enforces confirmation guards.

## Native autoresearch

Use Rust 1.89 or later, Git and a trusted checkout on macOS or Linux. This build links the ConnectLLM 0.3.0 library directly. Local searches need no gateway, ledger key or hosted credential. Start LM Studio's local server on port 1234 with a loaded model. Substitute its exact ID. The three Rust self-benchmarks require Python 3 and rustc. Other evaluators may use Bun or a different runtime.

```sh
cargo build --locked
target/debug/aptllm-runner --challenge rust-refinement --series qwen --model qwen/qwen4-35b-a3b --evaluations 14 --seconds 120
target/debug/aptllm-runner --challenge rust-refinement --series control --offline --evaluations 14
```

A series retains an atomic journal at `.aptllm/native/REVISION/CHALLENGE/SERIES.json`. Single runs have a fresh budget on each invocation. Reuse the series and settings to resume. Change the series to compare policies or models. The worker locks the challenge, measures the committed baseline, then offers up to six unseen grid points at a time. LM Studio receives only grid dimensions, direction, numeric observations and candidate options. The model selects an index using a strict JSON schema. Offline mode always takes the first point. Out-of-range answers stop the run. No model-generated program runs on your computer.

Each measurement uses the declared evaluator and files from Git HEAD in a disposable directory. Confirmation receives additional declared inputs. Two evaluations are reserved for the reference and best new development gain. A tie, guard regression or missing confirmation cannot produce a passing result. These checks run on the same machine. Inspect the result and replay before adoption. Trust the repository before running its programs. Temporary directories do not sandbox malicious code.

The initial native interface supports `challenges/NAME/aptllm.json` with a single numeric score, numeric JSON array solution and explicit confirmation rule. Use a `bounds` field or supply `--bounds` as JSON triples of minimum, maximum and step. Composite criteria, repeated seeds, external subjects, custom receipt schemas remain outside the native interface. CLI settings include `--repo`, `--port`, and `--policy '[25,30]'` for the proposal radius and percentage of global samples. Use separate trusted checkouts when testing concurrent work.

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
