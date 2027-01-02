//! Local research on committed numeric AptLLM challenges. No checkout writes outside .aptllm.
mod decimal;
mod hosted;
mod progress;
mod scoring;
mod search;
mod session;
mod snapshot;
mod studio;

use anyhow::{Context, Result, ensure};
use clap::Parser;
use search::{Point, menu};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot::{Guard, Snapshot, head};
use std::{
    collections::HashSet,
    fs::{self, File},
    path::{Path, PathBuf},
    time::Duration,
};
use studio::Studio;
use tokio::time::{Instant, timeout, timeout_at};

#[derive(Parser)]
#[command(
    version,
    about = "Search a trusted local AptLLM challenge. Supply a loaded LM Studio model or --offline."
)]
struct Args {
    #[arg(long, default_value = ".")]
    repo: PathBuf,
    #[command(flatten)]
    hosted: hosted::Options,
    #[arg(long)]
    challenge: String,
    /// JSON array of [minimum, maximum, step] triples. Defaults to the manifest.
    #[arg(long)]
    bounds: Option<String>,
    #[arg(long, required_unless_present_any = ["offline","pack","redraft"])]
    model: Option<String>,
    /// Repeat the four draft checks for an existing passing trial. No model or network.
    #[arg(long, requires="draft_seconds", conflicts_with_all=["model","offline","pack","bounds","cycles","policy","adaptive","watch"])]
    redraft: Option<std::num::NonZeroUsize>,
    /// Print a portable verification packet for a recorded one-based attempt. No model call.
    #[arg(long, conflicts_with_all=["model","offline","bounds","policy"])]
    pack: Option<std::num::NonZeroUsize>,
    #[arg(long, conflicts_with = "model")]
    offline: bool,
    #[arg(long, default_value_t = 1234)]
    port: u16,
    /// Total budget including baseline and two confirmation measurements.
    #[arg(long,default_value_t=14,value_parser=clap::value_parser!(u32).range(4..=1000))]
    evaluations: u32,
    #[arg(long,default_value_t=120,value_parser=clap::value_parser!(u64).range(1..=3300))]
    seconds: u64,
    /// Local radius and global proposal percentage as a JSON pair.
    #[arg(long)]
    policy: Option<String>,
    /// Switch between exploration and refinement based on measured progress.
    #[arg(long, conflicts_with_all=["policy","pack"])]
    adaptive: bool,
    /// Total local cycles for this persistent series, including interrupted cycles.
    #[arg(long,conflicts_with_all=["workspace","pack"],value_parser=clap::value_parser!(u32).range(1..=1000))]
    cycles: Option<u32>,
    /// Seconds between local cycles.
    #[arg(long,requires="cycles",default_value_t=60,value_parser=clap::value_parser!(u64).range(1..=86400))]
    pause: u64,
    /// Additional local time allowance for four replay measurements per passing result.
    #[arg(long,conflicts_with="pack",value_parser=clap::value_parser!(u64).range(1..=3300))]
    draft_seconds: Option<u64>,
    /// Start a separate history for a controlled comparison.
    #[arg(long, default_value = "default")]
    series: String,
}
struct Grid(Vec<[f64; 3]>);
impl Grid {
    fn checked_limits(&self, declared: Option<&[[f64; 3]]>) -> Result<Point> {
        let maxima = self.limits()?;
        if let Some(bounds) = declared {
            let allowed = Grid(bounds.to_vec());
            allowed.limits()?;
            allowed.encode(&self.0.iter().map(|b| b[0]).collect::<Vec<_>>())?;
            allowed.encode(&self.0.iter().map(|b| b[1]).collect::<Vec<_>>())?;
            for (axis, outer) in self.0.iter().zip(bounds) {
                let stride = axis[2] / outer[2];
                ensure!(
                    stride.round() >= 1.0 && (stride - stride.round()).abs() < 1e-6,
                    "Search must stay on the declared challenge grid"
                );
            }
        }
        Ok(maxima)
    }
    fn limits(&self) -> Result<Point> {
        ensure!((1..=64).contains(&self.0.len()), "Expected 1–64 dimensions");
        self.0
            .iter()
            .map(|[lo, hi, step]| {
                let n = (hi - lo) / step;
                ensure!(
                    lo < hi
                        && *step > 0.
                        && (1.0..=1e8).contains(&n)
                        && (n - n.round()).abs() < 1e-6
                        && lo + step > *lo
                        && hi - step < *hi,
                    "Invalid grid interval"
                );
                Ok(n.round() as u32)
            })
            .collect()
    }
    fn encode(&self, values: &[f64]) -> Result<Point> {
        ensure!(values.len() == self.0.len(), "Wrong number of coordinates");
        self.0
            .iter()
            .zip(values)
            .map(|([lo, hi, step], v)| {
                let x = (v - lo) / step;
                ensure!(
                    v >= lo && v <= hi && (x - x.round()).abs() < 1e-6,
                    "Candidate outside grid"
                );
                Ok(x.round() as u32)
            })
            .collect()
    }
    fn decode(&self, point: &Point) -> Vec<f64> {
        self.0
            .iter()
            .zip(point)
            .map(|([lo, hi, step], &n)| (lo + step * n as f64).min(*hi))
            .collect()
    }
}

#[derive(Serialize, Deserialize)]
struct Trial {
    point: Point,
    score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    parent: usize,
    options: Vec<Point>,
    choice: usize,
    #[serde(default)]
    policy: Option<[u32; 2]>,
}
#[derive(Serialize, Deserialize)]
struct Journal {
    #[serde(default)]
    spent: u32,
    settings: Value,
    trials: Vec<Trial>,
    reviews: Vec<Value>,
}
impl Journal {
    fn bind(&mut self, snap: &Snapshot) -> Result<()> {
        let benchmark = snap.fingerprint()?;
        // Legacy journals are safe to resume only if the old runner enforced
        // every scoring rule in this exact committed challenge.
        if self.settings.get("benchmark").is_none() && snap.c.validate.is_none() {
            ensure!(self.settings.is_object(), "Invalid journal settings");
            self.settings["benchmark"] = json!(benchmark);
        }
        ensure!(
            self.settings["benchmark"] == benchmark,
            "Journal predates validation or uses different rules. Start a new --series."
        );
        Ok(())
    }
}
fn save(path: &Path, state: &impl Serialize) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    serde_json::to_writer(&mut tmp, &state)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
fn better(direction: &str, x: f64, y: f64) -> bool {
    if direction == "max" { x > y } else { x < y }
}
fn regressions(guards: &[Guard], a: &Value, b: &Value) -> Result<Vec<String>> {
    let mut failed = vec![];
    for g in guards {
        let start = a[&g.metric]
            .as_f64()
            .context("Missing confirmation reference metric")?;
        let end = b[&g.metric]
            .as_f64()
            .context("Missing confirmation candidate metric")?;
        let (a, b) = if g.direction == "max" {
            (start, end)
        } else {
            (end, start)
        };
        if a > b && decimal::exceeds(a, b, g.tolerance) {
            failed.push(g.metric.clone());
        }
    }
    Ok(failed)
}
fn valid_id(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

async fn run(args: Args) -> Result<()> {
    ensure!(
        valid_id(&args.series) && valid_id(&args.challenge),
        "Invalid series or challenge"
    );
    let root = fs::canonicalize(&args.repo)?;
    let snap = Snapshot::load(&root, &args.challenge)?;
    let c = &snap.c;
    let dir = root
        .join(".aptllm/native")
        .join(&snap.revision)
        .join(&args.challenge);
    let host = args.hosted.target(&args.challenge)?;
    let dir = match &host {
        Some(target) => dir.join(target.scope()),
        None => dir,
    };
    fs::create_dir_all(&dir)?;
    let lock = File::options()
        .create(true)
        .write(true)
        .truncate(false)
        .open(dir.join("worker.lock"))?;
    lock.try_lock()
        .context("A native search is active for this challenge")?;
    let path = dir.join(format!("{}.json", args.series));
    if let Some(index) = args.pack.or(args.redraft) {
        let mut state: Journal = serde_json::from_reader(File::open(&path)?)?;
        state.bind(&snap)?;
        ensure!(
            state.settings["revision"] == snap.revision
                && state.settings["challenge"] == args.challenge,
            "Journal mismatch"
        );
        let grid = Grid(serde_json::from_value(state.settings["bounds"].clone())?);
        let maxima = grid.checked_limits(c.bounds.as_deref())?;
        grid.encode(&snap.original)?;
        let trial = state
            .trials
            .get(index.get() - 1)
            .context("Unknown attempt")?;
        let score = trial
            .score
            .context("Attempt failed validation. No score available.")?;
        ensure!(
            trial.point.len() == maxima.len()
                && trial.point.iter().zip(maxima).all(|(&v, hi)| v <= hi),
            "Invalid journal point"
        );
        let candidate = snap.numeric_json(&grid.decode(&trial.point))?;
        if args.redraft.is_some() {
            let review = state
                .reviews
                .iter()
                .find(|r| r["winner"] == index.get() && r["state"] == "passed")
                .context("Trial did not pass confirmation")?;
            ensure!(
                serde_json::from_value::<Vec<f64>>(review["candidate"].clone())?
                    == grid.decode(&trial.point)
                    && review["best"].as_f64() == Some(score),
                "Trial does not match review"
            );
            if args.hosted.workspace.is_some() {
                let id: uuid::Uuid = serde_json::from_value(review["assignment"].clone())?;
                let receipt: Value =
                    serde_json::from_reader(File::open(dir.join(format!(".receipt-{id}.json")))?)?;
                ensure!(
                    receipt["state"] == "completed"
                        && receipt["best"] == review["best"]
                        && receipt["baseline"] == review["baseline"],
                    "Missing matching receipt"
                );
            }
            return session::draft(&args, &root, &snap, &path, &state, review).await;
        }
        if c.validate.is_some() {
            ensure!(
                snap.measure(&grid.decode(&trial.point), false).await?.0 == score,
                "Replay changed"
            );
        }
        let digest = hex::encode(Sha256::digest(candidate.as_bytes()));
        println!(
            "{}",
            json!({"version":1,"revision":snap.revision,"benchmark":snap.fingerprint()?,"challenge":args.challenge,"candidate":candidate,"digest":digest,"score":trial.score})
        );
        return Ok(());
    }
    let bounds = match &args.bounds {
        Some(s) => serde_json::from_str(s)?,
        None => c.bounds.clone().context("Specify --bounds")?,
    };
    let grid = Grid(bounds);
    let maxima = grid.checked_limits(c.bounds.as_deref())?;
    let start = grid.encode(&snap.original)?;
    let axes = &args.hosted.idea_axes;
    ensure!(
        axes.is_empty() || (axes.len() == c.ideas.len() && axes.iter().all(|i| *i < maxima.len())),
        "Supply one valid zero-based axis per manifest idea"
    );
    let policy: [u32; 2] = serde_json::from_str(
        args.policy
            .as_deref()
            .unwrap_or(include_str!("../challenges/rust-refinement/policy.json")),
    )?;
    ensure!(
        (1..=100).contains(&policy[0]) && policy[1] <= 100,
        "Expected [radius 1–100, global 0–100]"
    );
    let adaptive = args
        .adaptive
        .then(|| {
            serde_json::from_str::<[u32; 5]>(include_str!(
                "../challenges/rust-adaptive/policy.json"
            ))
        })
        .transpose()?;
    if let Some([r, g, w, e, n]) = adaptive {
        ensure!(
            (1..=100).contains(&r)
                && (1..=100).contains(&w)
                && g <= 100
                && e <= 100
                && (1..=12).contains(&n),
            "Invalid adaptive settings"
        );
    }
    let mut settings = json!({"revision":snap.revision,"challenge":args.challenge,"model":args.model,"bounds":grid.0,"policy":policy,"direction":c.direction,"version":env!("CARGO_PKG_VERSION")});
    settings["benchmark"] = json!(snap.fingerprint()?);
    if let Some(config) = adaptive {
        settings["policy"] = json!({"adaptive":config});
    }
    if args.cycles.is_some() {
        settings["campaign"] = json!({"evaluations":args.evaluations,"seconds":args.seconds,"draft":args.draft_seconds});
    }
    let state: Journal = if path.try_exists()? {
        let mut data: Journal = serde_json::from_reader(File::open(&path)?)?;
        data.bind(&snap)?;
        ensure!(
            data.settings == settings,
            "Use a fresh --series for different search settings"
        );
        data
    } else {
        Journal {
            spent: 0,
            settings,
            trials: vec![],
            reviews: vec![],
        }
    };
    let model = match &args.model {
        Some(name) if host.is_none() => Some(Studio::open(name.clone(), args.port).await?),
        _ => None,
    };
    let mut worker = Worker {
        root,
        snap,
        path,
        state,
        model,
        grid,
        maxima,
        start,
        policy,
        adaptive,
    };
    if let Some(target) = host {
        return hosted::watch(target, &args, &mut worker).await;
    }
    session::local(&args, &mut worker).await
}

struct Worker {
    root: PathBuf,
    snap: Snapshot,
    path: PathBuf,
    state: Journal,
    model: Option<Studio>,
    grid: Grid,
    maxima: Point,
    start: Point,
    policy: [u32; 2],
    adaptive: Option<[u32; 5]>,
}
impl Worker {
    async fn search(
        &mut self,
        evaluations: u32,
        seconds: u64,
        assignment: Option<&str>,
        axis: Option<usize>,
    ) -> Result<Value> {
        let Self {
            root,
            snap,
            path,
            state,
            model,
            grid,
            maxima,
            start,
            policy,
            adaptive,
        } = self;
        // Match the Bun campaign. Keep the full-cycle timeout outside
        // this function so the held-out pair cannot exceed the total budget.
        let fraction = (2.0 / f64::from(evaluations)).max(0.2);
        let search_until =
            Instant::now() + Duration::from_secs_f64(seconds as f64 * (1.0 - fraction));
        let c = &snap.c;
        let eligible = |p: &Point| {
            axis.is_none_or(|a| {
                p.iter()
                    .zip(start.iter())
                    .enumerate()
                    .all(|(i, (x, y))| i == a || x == y)
            })
        };
        let mut seen: HashSet<_> = state.trials.iter().map(|r| r.point.clone()).collect();
        seen.insert(start.clone());
        let (baseline, reference_metrics) = snap.baseline(false).await?;
        let floors = c.guards(false);
        let begin = state.trials.len();
        let mut parent = start.clone();
        let mut parent_id = 0;
        let mut leader = baseline;
        let mut progress = progress::Progress::default();
        for (i, t) in state.trials.iter().enumerate() {
            ensure!(
                t.point.len() == maxima.len()
                    && t.point.iter().zip(maxima.iter()).all(|(v, m)| v <= m),
                "Invalid history"
            );
            if !eligible(&t.point) {
                continue;
            }
            let Some(score) = t.score else {
                // Rebuild the same policy state that a continuous run sees.
                progress.observe(false);
                continue;
            };
            let improved = better(&c.direction, score, leader);
            progress.observe(improved);
            if improved {
                leader = score;
                parent = t.point.clone();
                parent_id = i + 1;
            }
        }
        let mut winner = None;
        let mut best = baseline;
        for _ in 0..evaluations - 3 {
            if Instant::now() >= search_until {
                break;
            }
            ensure!(head(root)? == snap.revision, "HEAD changed");
            let seed = state.trials.len() as u64 + 1;
            let active = adaptive.map_or(*policy, |config| progress.policy(config));
            let options = if let Some(i) = axis {
                let used = seen
                    .iter()
                    .filter(|p| eligible(p))
                    .map(|p| vec![p[i]])
                    .collect();
                menu(&[maxima[i]], &[parent[i]], &used, active, seed)
                    .into_iter()
                    .map(|v| {
                        let mut full = start.clone();
                        full[i] = v[0];
                        full
                    })
                    .collect()
            } else {
                menu(maxima, &parent, &seen, active, seed)
            };
            if options.is_empty() {
                break;
            }
            let choice = if let Some(client) = model.as_ref() {
                let rows: Vec<_> = state
                    .trials
                    .iter()
                    .rev()
                    .filter(|t| t.score.is_some() && eligible(&t.point))
                    .take(16)
                    .map(|r| json!([r.point, r.score]))
                    .collect();
                let choice = client.choose(
                    json!({"incumbent":[parent,leader],"recent":rows}),
                    &options,
                    maxima,
                    &c.direction,
                );
                match timeout_at(search_until, choice).await {
                    Ok(selected) => selected?,
                    Err(_) => break,
                }
            } else {
                0
            };
            let point = options[choice].clone();
            ensure!(seen.insert(point.clone()), "Repeated point");
            let values = grid.decode(&point);
            ensure!(
                grid.encode(&values)? == point,
                "Unrepresentable grid coordinate"
            );
            let measured = timeout_at(search_until, snap.proposal(&values)).await;
            let (score, error) = match measured {
                Err(_) => (
                    None,
                    Some("Proposal out of time. Score withheld.".to_owned()),
                ),
                Ok(Err(cause)) => return Err(cause),
                Ok(Ok(Some((score, m))))
                    if regressions(&floors, &reference_metrics, &m)?.is_empty() =>
                {
                    (Some(score), None)
                }
                Ok(Ok(Some(_))) => (
                    None,
                    Some("Development criterion regressed. Score withheld.".to_owned()),
                ),
                Ok(Ok(None)) => (None, Some("Validation failed. Score withheld.".to_owned())),
            };
            state.trials.push(Trial {
                point: point.clone(),
                score,
                error,
                parent: parent_id,
                choice,
                policy: Some(active),
                options,
            });
            let index = state.trials.len();
            let Some(score) = score else {
                progress.observe(false);
                save(path, state)?;
                eprintln!(
                    "attempt {index}   {}",
                    state.trials[index - 1]
                        .error
                        .as_deref()
                        .unwrap_or("Score withheld")
                );
                continue;
            };
            let improved = better(&c.direction, score, leader);
            progress.observe(improved);
            if improved {
                leader = score;
                parent = point;
                parent_id = index;
            }
            if better(&c.direction, score, best) {
                winner = Some(index);
                best = score;
            }
            save(path, state)?;
            eprintln!("attempt {index}   score {score:.6}   best this run {best:.6}");
        }
        let mut review = json!({"state":"no-gain","baseline":baseline,"best":best,"winner":winner,"start":begin,"proposals":state.trials.len()-begin,"journal":path});
        let valid = state.trials[begin..]
            .iter()
            .filter(|t| t.score.is_some())
            .count();
        review["validProposals"] = json!(valid);
        if valid == 0 && state.trials.len() > begin {
            review["state"] = json!("no-valid-proposals");
        }
        if let Some(id) = assignment {
            review["assignment"] = json!(id);
            review["axis"] = json!(axis);
        }
        if let Some(i) = winner {
            let values = grid.decode(&state.trials[i - 1].point);
            let (reference, a) = snap.baseline(true).await?;
            let (confirmation, b) = snap.measure(&values, true).await?;
            let failed = regressions(&c.guards(true), &a, &b)?;
            let decision = if !failed.is_empty() || better(&c.direction, reference, confirmation) {
                "regression"
            } else if reference == confirmation {
                "tie"
            } else {
                "passed"
            };
            review["state"] = json!(decision);
            review["confirmation"] = json!({"reference":reference,"score":confirmation,"metrics":[a,b],"regressions":failed});
            if decision == "passed" {
                review["candidate"] = json!(values);
            }
        }
        ensure!(head(root)? == snap.revision, "HEAD changed");
        review["evaluations"] =
            json!(1 + state.trials.len() - begin + if winner.is_some() { 2 } else { 0 });
        state.reviews.push(review.clone());
        save(path, state)?;
        Ok(review)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = Args::parse();
    if args.hosted.workspace.is_some() || args.cycles.is_some() || args.draft_seconds.is_some() {
        return run(args).await;
    }
    timeout(Duration::from_secs(args.seconds), run(args))
        .await
        .context("Time budget expired")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fraction_grid() {
        let g = Grid(vec![[0., 1., 0.05], [5., 95., 5.]]);
        assert_eq!(g.limits().unwrap(), vec![20, 18]);
        assert_eq!(g.encode(&[0.3, 15.]).unwrap(), vec![6, 2]);
        assert!(g.encode(&[0.31, 15.]).is_err());
        assert!(Grid(vec![[0., 1., 0.7]]).limits().is_err());
    }
    #[test]
    fn guards_use_decimal_boundaries() {
        for (start, end, tolerance, passes) in [
            (0.8, 0.7, 0.1, true),
            (0.8, 0.6999999999999998, 0.1, false),
            (0.3, 0.19999999999999998, 0.1, false),
            (0.1, -0.2, 0.3, true),
            (1., -5e-324, 1., false),
            (1e-7, 9e-8, 1e-8, true),
        ] {
            for (direction, a, b) in [("min", end, start), ("max", start, end)] {
                let guards = [Guard {
                    metric: "v".into(),
                    direction: direction.into(),
                    tolerance,
                }];
                let losses = regressions(&guards, &json!({"v":a}), &json!({"v":b})).unwrap();
                assert_eq!(
                    losses.is_empty(),
                    passes,
                    "{direction} {a} to {b} within {tolerance}"
                );
            }
        }
    }
    #[test]
    fn guards_block_regressions() {
        let guards = [Guard {
            metric: "hits".into(),
            direction: "max".into(),
            tolerance: 0.,
        }];
        assert_eq!(
            regressions(&guards, &json!({"hits":3}), &json!({"hits":2})).unwrap(),
            vec!["hits"]
        );
        assert!(regressions(&guards, &json!({}), &json!({})).is_err());
    }
}
