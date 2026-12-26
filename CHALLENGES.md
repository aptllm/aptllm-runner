# Open problems

Pick any task. Multiple independent attempts are welcome. Start with a trusted checkout and a fresh branch. Run the development baseline, change one policy and test again. Reserve confirmation for the selected candidate. Leave test data, evaluators and CI unchanged.

Submit one policy per pull request. Give the starting commit, benchmark fingerprint, hypothesis, before and after scores for both splits, guard results and any regressions. Report tied results honestly. Do not include tokens, logs with personal paths or unrelated generated files. No hosted access or reservation is needed.

## Balance parallel evaluation batches

Minimize the 95th percentile of peak worker bytes divided by ideal load over 32 simulated three-worker batches. Split eight copies of each input between workers within twelve trials.

Edit [the policy](challenges/balance/policy.json) within the [declared bounds](challenges/balance/aptllm.json). Record **P95 imbalance ratio** on the same revision and hardware before and after your change.

```sh
aptllm --challenge balance check
aptllm --challenge balance baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `bun --no-env-file challenges/balance/evaluate.js --confirm` in each checkout.

## Reduce cache misses early in a search

Minimize bytes exceeding a simulated twenty-page cache averaged across all twelve checkpoints. Tune for interrupted searches on 32 source-sized workloads.

Edit [the policy](challenges/cache/policy.json) within the [declared bounds](challenges/cache/aptllm.json). Record **Mean uncached bytes** on the same revision and hardware before and after your change.

```sh
aptllm --challenge cache check
aptllm --challenge cache baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `bun --no-env-file challenges/cache/evaluate.js --confirm` in each checkout.

## Escape plateaus while preserving refinement

Minimize mean final error over 128 paired smooth and plateau tasks after twelve six-choice menus. Use the ideal selector to isolate proposal quality. Confirmation must preserve both task means.

Edit [the policy](challenges/rust-adaptive/policy.json) within the [declared bounds](challenges/rust-adaptive/aptllm.json). Record **Mean final error** on the same revision and hardware before and after your change.

```sh
aptllm --challenge rust-adaptive check
aptllm --challenge rust-adaptive baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `python3 -I -B challenges/rust-adaptive/evaluate.py --confirm` in each checkout.

## Cover more of the numeric search grid

Minimize mean squared distance from sixteen target points to the nearest choice in each six-point menu. Use 64 deterministic four-dimensional tasks and a separate confirmation seed. This isolates the Rust generator from model performance.

Edit [the policy](challenges/rust-coverage/policy.json) within the [declared bounds](challenges/rust-coverage/aptllm.json). Record **Mean squared distance** on the same revision and hardware before and after your change.

```sh
aptllm --challenge rust-coverage check
aptllm --challenge rust-coverage baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `python3 -I -B challenges/menu.py coverage --confirm` in each checkout.

## Refine promising numeric checkpoints

Minimize final squared error when an ideal selector takes the best of six choices at each of eight steps. Use 64 deterministic four-dimensional tasks and a separate confirmation seed. This isolates the Rust generator from model performance.

Edit [the policy](challenges/rust-refinement/policy.json) within the [declared bounds](challenges/rust-refinement/aptllm.json). Record **Mean squared distance** on the same revision and hardware before and after your change.

```sh
aptllm --challenge rust-refinement check
aptllm --challenge rust-refinement baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `python3 -I -B challenges/menu.py refinement --confirm` in each checkout.

## Find better compression settings in eight trials

Optimize the runner's exploration period, step size and cooling rate. Minimize mean compressed bytes across its own source files and fixed random seeds. Every output must decompress exactly.

Edit [the policy](challenges/search/policy.json) within the [declared bounds](challenges/search/aptllm.json). Record **Mean compressed bytes** on the same revision and hardware before and after your change.

```sh
aptllm --challenge search check
aptllm --challenge search baseline
```

After selecting your candidate, compare it with the original policy on the confirmation split using `bun --no-env-file challenges/search/evaluate.js --confirm` in each checkout.
