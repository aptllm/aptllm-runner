//! Hosted leases are scoped to a trusted commit. The server supplies budgets, never commands.
use crate::{Args, Worker, head, save};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, IsTerminal},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, sleep, timeout};
use uuid::Uuid;

#[derive(clap::Args)]
pub struct Options {
    /// Claim one hosted assignment. Read the project contributor token from stdin.
    #[arg(long, requires = "project")]
    pub workspace: Option<String>,
    #[arg(long, requires = "workspace")]
    project: Option<String>,
    /// Restrict each idea to one coordinate, in committed idea order.
    #[arg(long, requires = "workspace", value_delimiter = ',')]
    pub idea_axes: Vec<usize>,
    /// Poll between assignments. Stop on SIGINT or SIGTERM after the current job.
    #[arg(long, requires = "workspace", conflicts_with = "pack")]
    watch: bool,
    /// Maximum accepted assignments per watch session.
    #[arg(long,default_value_t=8,value_parser=clap::value_parser!(u32).range(1..=1000))]
    jobs: u32,
    /// Polling interval in seconds.
    #[arg(long,default_value_t=30,value_parser=clap::value_parser!(u64).range(5..=300))]
    interval: u64,
    /// Stop taking new work after this many hours.
    #[arg(long,default_value_t=8,value_parser=clap::value_parser!(u64).range(1..=24))]
    hours: u64,
    /// Optional maximum idle time before the first job or between jobs.
    #[arg(long,requires="watch",value_parser=clap::value_parser!(u64).range(1..=86400))]
    idle_seconds: Option<u64>,
    /// Use an isolated HTTP loopback platform instead of the pilot API.
    #[arg(long,requires="workspace",value_parser=clap::value_parser!(u16).range(1..))]
    local_api_port: Option<u16>,
}
pub struct Target {
    origin: String,
    address: Value,
}
impl Options {
    pub fn target(&self, challenge: &str) -> Result<Option<Target>> {
        let (Some(workspace), Some(project)) = (&self.workspace, &self.project) else {
            return Ok(None);
        };
        for s in [workspace.as_str(), project, challenge] {
            ensure!(
                (1..=48).contains(&s.len())
                    && !s.starts_with('-')
                    && s.bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'),
                "Invalid hosted scope"
            );
        }
        let origin = self
            .local_api_port
            .map(|p| format!("http://127.0.0.1:{p}"))
            .unwrap_or_else(|| "https://api.aptllm.com".into());
        Ok(Some(Target {
            origin,
            address: json!({"workspace":workspace,"project":project,"challenge":challenge}),
        }))
    }
}
impl Target {
    pub fn scope(&self) -> String {
        format!(
            "hosted-{}",
            hex::encode(Sha256::digest(
                json!([self.origin, self.address]).to_string()
            ))
        )
    }
}

struct Api {
    http: reqwest::Client,
    target: Target,
    token: reqwest::header::HeaderValue,
}
impl Api {
    fn new(target: Target) -> Result<Self> {
        ensure!(
            !io::stdin().is_terminal(),
            "Pipe a project token through stdin. Do not pass it as an argument."
        );
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        let value = line.trim();
        ensure!(
            !value.is_empty() && value.len() <= 512,
            "Missing or invalid token"
        );
        let mut token = reqwest::header::HeaderValue::from_str(&format!("Bearer {value}"))
            .context("Invalid token")?;
        token.set_sensitive(true);
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            http,
            target,
            token,
        })
    }
    async fn post(&self, method: &str, body: &Value) -> Result<Value> {
        // Claims spend budget. Only reads and identical reports can be retried.
        let attempts = if matches!(method, "runner_report" | "context" | "brief") {
            3
        } else {
            1
        };
        for i in 0..attempts {
            if i > 0 {
                sleep(Duration::from_millis(500 * i)).await;
            }
            let send = self
                .http
                .post(format!("{}/v1/{method}", self.target.origin))
                .header(reqwest::header::AUTHORIZATION, self.token.clone())
                .json(body)
                .send()
                .await;
            let Ok(mut response) = send else { continue };
            let status = response.status();
            if status.is_server_error() || status.as_u16() == 429 {
                continue;
            }
            response
                .error_for_status_ref()
                .map_err(|err| err.without_url())
                .with_context(|| format!("{method} returned HTTP {status}"))?;
            ensure!(status.is_success(), "Unexpected HTTP redirect");

            let mut buffer = Vec::new();
            loop {
                match response.chunk().await {
                    Ok(Some(bytes)) => {
                        ensure!(buffer.len() + bytes.len() <= 2_097_152, "Oversize response");
                        buffer.extend_from_slice(&bytes);
                    }
                    Ok(None) => {
                        return serde_json::from_slice(&buffer).context("Invalid API response");
                    }
                    Err(_) => break,
                }
            }
        }
        bail!("{method} temporarily unavailable")
    }
}

#[derive(Deserialize)]
struct Job {
    id: Uuid,
    lease: Uuid,
    checkpoint: Option<Uuid>,
    numeric: bool,
    #[serde(skip)]
    accepts_confirmation: bool,
    evaluations: u32,
    seconds: u64,
    expires: u64,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Serialize, Deserialize)]
struct Pending {
    report: Value,
    release: Option<Value>,
    expires: u64,
}

async fn deliver(api: &Api, path: &Path, pending: &Pending) -> Result<Value> {
    if let Some(body) = &pending.release
        && api.post("release", body).await.is_err()
    {
        eprintln!("Reservation already released or will expire");
    }
    let response = api.post("runner_report", &pending.report).await;
    if let Err(error) = &response
        && pending.expires <= now()
        && error
            .downcast_ref::<reqwest::Error>()
            .and_then(|e| e.status())
            == Some(reqwest::StatusCode::CONFLICT)
    {
        let id = serde_json::from_value::<Uuid>(pending.report["id"].clone())?;
        fs::rename(path, path.with_file_name(format!(".rejected-{id}.json")))?;
        bail!("Expired report {id} rejected and archived. Check the assignment before restarting.");
    }
    let receipt = response?;
    let sent = &pending.report["result"];
    ensure!(
        receipt["state"] == sent["state"],
        "Mismatched receipt state"
    );
    if sent["state"] == "completed" {
        if let Some(check) = sent.get("reportedConfirmation") {
            for key in ["reference", "score", "failedGuards"] {
                ensure!(
                    receipt["reportedConfirmation"][key].as_f64() == check[key].as_f64(),
                    "Mismatched confirmation receipt"
                );
            }
        }
        for field in ["baseline", "best", "evaluations"] {
            ensure!(
                receipt[field].as_f64() == sent[field].as_f64(),
                "Mismatched report receipt"
            );
        }
    }
    let id = serde_json::from_value::<Uuid>(pending.report["id"].clone())?;
    save(
        &path.with_file_name(format!(".receipt-{id}.json")),
        &receipt,
    )?;
    fs::remove_file(path)?;
    println!("{}", json!({"assignment":id,"receipt":receipt}));
    ensure!(
        receipt["state"] == "completed",
        "Assignment ended without completion"
    );
    Ok(receipt)
}

async fn reserve(
    api: &Api,
    worker: &Worker,
    target: &Value,
    job: &Job,
    pending: &mut Pending,
    path: &Path,
) -> Result<()> {
    let ctx = api.post("context", &api.target.address).await?;
    ensure!(
        ctx["github"]["revision"] == worker.snap.revision
            && ctx["benchmark"] == target["benchmark"],
        "Stale repository context"
    );
    let brief = api.post("brief", target).await?;
    ensure!(
        brief["solution"] == worker.snap.c.solution && brief["revision"] == worker.snap.revision,
        "Stale research brief"
    );
    let id = brief
        .pointer("/recommendation/claim/idea")
        .and_then(Value::as_str)
        .context("No available idea")?;
    let idea = ctx["ideas"]
        .as_array()
        .and_then(|ideas| ideas.iter().find(|v| v["id"] == id))
        .context("Unknown idea")?;
    let task = idea["task"]
        .as_str()
        .context("No task")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    ensure!(hex::encode(Sha256::digest(task)) == id, "Mismatched idea");
    let mut reservation = target.clone();
    reservation["idea"] = json!(id);
    reservation["run"] = json!(Uuid::new_v4());
    pending.release = Some(reservation.clone());
    save(path, pending)?;
    reservation["minutes"] = json!((job.seconds + 120).div_ceil(60));
    reservation["assignment"] = json!({"id":job.id,"lease":job.lease});
    let claimed = api.post("claim", &reservation).await?;
    ensure!(claimed["idea"] == id, "Unexpected reservation");
    Ok(())
}

// Keep the raw guard metrics, inputs, candidate and local paths private.
fn confirmation_summary(check: &Value) -> Result<Value> {
    Ok(json!({
        "reference":check["reference"].as_f64().context("Missing confirmation reference")?,
        "score":check["score"].as_f64().context("Missing confirmation score")?,
        "failedGuards":check["regressions"].as_array().context("Missing guard checks")?.len()
    }))
}

#[test]
fn only_send_aggregate_confirmation_evidence() {
    let check = json!({"reference":77.5,"score":64.2,"regressions":["hits"],"metrics":[{"hits":3},{"hits":2}]});
    assert_eq!(
        confirmation_summary(&check).unwrap(),
        json!({"reference":77.5,"score":64.2,"failedGuards":1})
    );
    assert!(confirmation_summary(&json!({"reference":77.5,"score":64.2})).is_err());
}

async fn evaluate_job(
    api: &Api,
    args: &Args,
    worker: &mut Worker,
    target: &Value,
    path: &Path,
    job: &Job,
    pending: &mut Pending,
) -> Result<Value> {
    ensure!(
        (4..=args.evaluations).contains(&job.evaluations)
            && (1..=args.seconds).contains(&job.seconds),
        "Assignment outside paired budgets"
    );
    ensure!(
        job.checkpoint.is_none(),
        "Native jobs require a repository baseline"
    );
    let numeric = worker.snap.c.volunteer.is_some()
        && worker.snap.c.criteria.is_none()
        && worker.snap.c.direction == "max";
    ensure!(numeric == job.numeric, "Scoring mode mismatch");
    reserve(api, worker, target, job, pending, path).await?;
    let axis = if args.hosted.idea_axes.is_empty() {
        None
    } else {
        let id = &pending.release.as_ref().context("Missing reservation")?["idea"];
        let index = worker
            .snap
            .c
            .ideas
            .iter()
            .position(|t| {
                hex::encode(Sha256::digest(
                    t.split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .to_lowercase(),
                )) == *id
            })
            .context("Idea not in committed manifest")?;
        Some(args.hosted.idea_axes[index])
    };
    ensure!(
        head(&worker.root)? == worker.snap.revision,
        "Checkout changed"
    );
    ensure!(
        job.expires > now() + (job.seconds + 10) * 1000,
        "Insufficient remaining lease"
    );
    pending.report["result"] = json!({"state":"failed"});
    save(path, pending)?;
    let start = Instant::now();
    let review = timeout(
        Duration::from_secs(job.seconds),
        worker.search(
            job.evaluations,
            job.seconds,
            Some(&job.id.to_string()),
            axis,
        ),
    )
    .await
    .context("Assignment timed out")??;
    ensure!(review["proposals"] != 0, "Grid exhausted");
    ensure!(
        review["validProposals"] != 0,
        "No proposal passed validation"
    );
    let mut result = json!({"state":"completed","baseline":review["baseline"],"best":review["best"],"evaluations":review["evaluations"],"elapsedMs":start.elapsed().as_millis()});
    if numeric {
        let weights = match review["winner"].as_u64() {
            Some(index) => worker
                .grid
                .decode(&worker.state.trials[index as usize - 1].point),
            None => worker.snap.original.clone(),
        };
        ensure!(
            weights.len() == 4 && weights.iter().all(|x| (0.0..=10.0).contains(x)),
            "Invalid ranking weights"
        );
        result["weights"] = json!(weights);
    } else if job.accepts_confirmation
        && let Some(check) = review.get("confirmation")
    {
        result["reportedConfirmation"] = confirmation_summary(check)?;
    }
    println!("{review}");
    Ok(result)
}

async fn cycle(
    api: &Api,
    args: &Args,
    worker: &mut Worker,
    target: &Value,
    path: &Path,
) -> Result<bool> {
    let mut active = target.clone();
    active["revision"] = json!(worker.snap.revision);
    let mut request = active.clone();
    request["seconds"] = json!(args.seconds);
    request["evaluations"] = json!(args.evaluations);
    let response = api.post("runner_claim", &request).await?;
    let assignment = response
        .get("assignment")
        .context("Missing assignment field")?;
    if assignment.is_null() {
        return Ok(false);
    }
    let mut job: Job = serde_json::from_value(assignment.clone())?;
    job.accepts_confirmation = response["acceptsConfirmation"] == true;
    ensure!(job.expires > now(), "Lease expired");
    active["id"] = json!(job.id);
    active["lease"] = json!(job.lease);
    active["result"] = json!({"state":"blocked"});
    let mut pending = Pending {
        report: active,
        release: None,
        expires: job.expires,
    };
    save(path, &pending)?;
    let outcome = evaluate_job(api, args, worker, target, path, &job, &mut pending).await;
    match outcome {
        Ok(result) => pending.report["result"] = result,
        Err(e) => eprintln!("Assignment {}: {e}", job.id),
    }
    save(path, &pending)?;
    deliver(api, path, &pending).await?;
    let review = worker.state.reviews.last().context("Missing review")?;
    ensure!(review["assignment"] == job.id.to_string(), "Wrong review");
    crate::session::draft(
        args,
        &worker.root,
        &worker.snap,
        &worker.path,
        &worker.state,
        review,
    )
    .await?;
    Ok(true)
}

pub async fn watch(target: Target, args: &Args, worker: &mut Worker) -> Result<()> {
    let api = Api::new(target)?;
    let mut scope = api.target.address.clone();
    scope["benchmark"] = json!(worker.snap.fingerprint()?);
    let path = worker.path.with_file_name(".pending.json");
    let mut done = 0;
    if path.try_exists()? {
        let pending: Pending = serde_json::from_reader(fs::File::open(&path)?)?;
        for field in ["workspace", "project", "challenge", "benchmark"] {
            ensure!(
                pending.report[field] == scope[field],
                "Pending report scope mismatch"
            );
        }
        ensure!(
            pending.report["revision"] == worker.snap.revision,
            "Stale pending revision"
        );
        deliver(&api, &path, &pending).await?;
        done += 1;
    }
    let until = Instant::now() + Duration::from_secs(args.hosted.hours * 3600);
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let max_jobs = if args.hosted.watch {
        args.hosted.jobs
    } else {
        1
    };
    // A replay only needs the saved report and a fresh credential.
    if done < max_jobs
        && let Some(name) = &args.model
    {
        worker.model = Some(crate::Studio::open(name.clone(), args.port).await?);
    }
    let idle_deadline = || {
        args.hosted
            .idle_seconds
            .map(|s| Instant::now() + Duration::from_secs(s))
            .unwrap_or(until)
            .min(until)
    };
    let mut deadline = idle_deadline();
    while done < max_jobs && Instant::now() < deadline {
        ensure!(
            head(&worker.root)? == worker.snap.revision,
            "Checkout revision changed"
        );
        if cycle(&api, args, worker, &scope, &path).await? {
            done += 1;
            deadline = idle_deadline();
        } else {
            println!("{{\"state\":\"idle\"}}");
        }
        if !args.hosted.watch || done >= args.hosted.jobs {
            break;
        }
        tokio::select! {
          _=terminate.recv()=>break,
          _=interrupt.recv()=>break,
          _=tokio::time::sleep_until(deadline.min(Instant::now()+Duration::from_secs(args.hosted.interval)))=>{}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn scope(workspace: &str, port: Option<u16>) -> Result<String> {
        let mut args = Args::try_parse_from([
            "worker",
            "--offline",
            "--challenge",
            "native",
            "--workspace",
            workspace,
            "--project",
            "search",
        ])?;
        args.hosted.local_api_port = port;
        Ok(args.hosted.target("native")?.unwrap().scope())
    }

    #[test]
    fn separates_local_and_hosted_tenants() {
        let live = scope("lab", None).unwrap();
        assert_ne!(live, scope("lab", Some(3000)).unwrap());
        assert_ne!(live, scope("other", None).unwrap());
        assert!(scope("../lab", None).is_err());
    }
}
