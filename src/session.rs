use crate::{Args, Journal, Snapshot, Worker, better, head, regressions, save};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::{fs, process::Command, time::Duration};
use tokio::time::{sleep, timeout};

pub async fn local(args: &Args, worker: &mut Worker) -> Result<()> {
    let cap = args.cycles.unwrap_or(1);
    let mut used = if args.cycles.is_some() {
        worker.state.spent
    } else {
        0
    };
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    while used < cap {
        ensure!(
            head(&worker.root)? == worker.snap.revision,
            "Checkout changed"
        );
        used += 1;
        if args.cycles.is_some() {
            // Debit before doing any work, even if this process is killed mid-cycle.
            worker.state.spent = used;
            save(&worker.path, &worker.state)?;
        }
        let review = timeout(
            Duration::from_secs(args.seconds),
            worker.search(args.evaluations, args.seconds, None, None),
        )
        .await
        .context("Cycle timed out")??;
        println!("{review}");
        draft(
            args,
            &worker.root,
            &worker.snap,
            &worker.path,
            &worker.state,
            &review,
        )
        .await?;
        if used == cap || review["proposals"] == 0 {
            break;
        }
        tokio::select! {
            _ = term.recv() => break,
            _ = interrupt.recv() => break,
            _ = sleep(Duration::from_secs(args.pause)) => {}
        }
    }
    Ok(())
}

pub async fn draft(
    args: &Args,
    root: &Path,
    snap: &Snapshot,
    path: &Path,
    state: &Journal,
    review: &Value,
) -> Result<()> {
    let Some(seconds) = args.draft_seconds else {
        return Ok(());
    };
    if review["state"] != "passed" {
        return Ok(());
    }
    timeout(
        Duration::from_secs(seconds),
        replay(root, snap, path, state, review),
    )
    .await
    .context("Draft replay timeout")?
}

async fn replay(
    root: &Path,
    snap: &Snapshot,
    path: &Path,
    state: &Journal,
    review: &Value,
) -> Result<()> {
    let c = &snap.c;
    let revision = &snap.revision;
    let point: Vec<f64> = serde_json::from_value(review["candidate"].clone())?;
    let winner = review["winner"].as_u64().context("Missing winner")?;
    ensure!(head(root)? == *revision, "Checkout changed");
    let (base, baseline_metrics) = snap.baseline(false).await?;
    let (best, proposal_metrics) = snap.measure(&point, false).await?;
    let (reference, a) = snap.baseline(true).await?;
    let (score, b) = snap.measure(&point, true).await?;
    let confirmation = &review["confirmation"];
    ensure!(
        better(&c.direction, best, base)
            && better(&c.direction, score, reference)
            && review["baseline"].as_f64() == Some(base)
            && review["best"].as_f64() == Some(best)
            && confirmation["reference"].as_f64() == Some(reference)
            && confirmation["score"].as_f64() == Some(score)
            && confirmation["metrics"] == json!([a, b])
            && regressions(&c.guards(false), &baseline_metrics, &proposal_metrics)?.is_empty()
            && regressions(&c.guards(true), &a, &b)?.is_empty(),
        "Draft replay changed"
    );
    let name = &c.solution;
    let original = Command::new("git")
        .current_dir(root)
        .args(["cat-file", "blob", &format!("{revision}:{name}")])
        .output()?;
    ensure!(original.status.success(), "Missing solution");
    let temp = tempfile::tempdir()?;
    let candidate = snap.numeric_json(&point)?;
    for (side, content) in [("a", &original.stdout[..]), ("b", candidate.as_bytes())] {
        let path = temp.path().join(side).join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, content)?;
    }
    let diff = Command::new("git")
        .current_dir(temp.path())
        .args([
            "diff",
            "--no-index",
            "--no-prefix",
            "--no-ext-diff",
            "--no-textconv",
            "--text",
            "--",
            &format!("a/{name}"),
            &format!("b/{name}"),
        ])
        .output()?;
    ensure!(
        diff.status.code() == Some(1) && !diff.stdout.is_empty(),
        "No candidate patch"
    );
    let prefix = format!(
        "{}.trial-{winner}-",
        path.file_stem().unwrap().to_string_lossy()
    );
    let tmp = tempfile::Builder::new()
        .prefix(&prefix)
        .tempdir_in(path.parent().unwrap())
        .context("Create private draft directory")?;
    let benchmark = snap.fingerprint()?;
    let confirmation_pin = snap.confirmation_fingerprint(&benchmark)?;
    let validated = c.validate.is_some();
    let mut argv = vec![
        "aptllm",
        "--challenge",
        snap.challenge(),
        "--expect-benchmark",
        &benchmark,
        "review",
        "--base",
        revision,
    ];
    if validated {
        argv.push("--require-validation");
    }
    argv.extend(["--expect-confirmation", &confirmation_pin, "--dry-run"]);
    let command = argv.join(" ");
    let mut evidence = review.clone();
    evidence.as_object_mut().unwrap().remove("journal");
    evidence["settings"] = state.settings.clone();
    evidence["benchmark"] = json!(benchmark);
    evidence["replayEvaluations"] = json!(4);
    evidence["replayValidations"] = json!(if validated { 4 } else { 0 });
    evidence["validation"] = json!(if validated { "passed" } else { "undeclared" });
    evidence["preview"] = json!({
        "challenge": snap.challenge(), "base": revision,
        "benchmark": benchmark, "confirmationFingerprint": confirmation_pin,
        "baseSha256": hex::encode(Sha256::digest(&original.stdout)),
        "workingSha256": hex::encode(Sha256::digest(candidate.as_bytes())),
        "argv": argv, "command": command,
    });
    fs::write(tmp.path().join("candidate.patch"), diff.stdout)?;
    fs::write(
        tmp.path().join("review.json"),
        serde_json::to_vec_pretty(&evidence)?,
    )?;
    ensure!(head(root)? == *revision, "Checkout changed");
    // Publish PR.md last as the completion marker, without renaming a directory tree.
    let mut marker = tempfile::NamedTempFile::new_in(tmp.path())?;
    let validation = if validated {
        "Required validation passed for the base and the edit on both replays."
    } else {
        "No validation command was declared. Check correctness separately."
    };
    let body = format!(
        "Update {name}\n\nBase `{revision}` · benchmark `{benchmark}`\n\n\
         Development moved from {base} to {best}.\n\
         Confirmation moved from {reference} to {score}.\n\n\
         {validation}\n\n\
         ### Review this edit\n\n\
         In a clean checkout of the base commit, inspect and apply `candidate.patch`. Preview with AptLLM CLI v0.15.0 or later.\n\n\
         ```sh\n{command}\n```\n\n\
         Match both file hashes to `review.json`. Inspect the evaluator and run the project tests, including a test that would catch a shortcut. Review the budget before running the returned plan in isolation.\n\n\
         Trial {winner}. Independent review is still required.\n"
    );
    std::io::Write::write_all(&mut marker, body.as_bytes())?;
    marker.as_file().sync_all()?;
    marker
        .persist_noclobber(tmp.path().join("PR.md"))
        .context("Publish draft marker")?;
    let target = tmp.keep();
    println!(
        "{}",
        json!({"state":"draft-ready","out":target,"winner":winner})
    );
    Ok(())
}
