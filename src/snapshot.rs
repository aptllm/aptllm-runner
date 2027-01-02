use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Component, Path},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{io::AsyncReadExt, time::timeout};

// Keep CLI guard key order when serializing the confirmation identity.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Guard {
    pub metric: String,
    pub direction: String,
    #[serde(default)]
    pub tolerance: f64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Confirmation {
    flag: String,
    #[serde(default)]
    inputs: Vec<String>,
    #[serde(default)]
    pub guards: Vec<Guard>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Challenge {
    metric: String,
    pub direction: String,
    pub solution: String,
    pub volunteer: Option<Value>,
    pub criteria: Option<Vec<crate::scoring::Criterion>>,
    pub receipt_schema: Option<String>,
    pub subjects: Option<Vec<crate::scoring::Subject>>,
    #[serde(default)]
    pub ideas: Vec<String>,
    inputs: Vec<String>,
    #[serde(default)]
    proposal_inputs: Vec<String>,
    evaluate: Vec<String>,
    pub validate: Option<Vec<String>>,
    timeout_ms: u64,
    pub confirmation: Confirmation,
    pub bounds: Option<Vec<[f64; 3]>>,
}
pub struct Snapshot {
    pub revision: String,
    name: String,
    pub c: Challenge,
    pub original: Vec<f64>,
    scalar: bool,
    original_bytes: Vec<u8>,
    executable: HashSet<String>,
    files: Vec<(String, Vec<u8>, bool)>,
}
fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("git").current_dir(root).args(args).output()?;
    ensure!(
        output.status.success(),
        "Unable to read committed Git input {}",
        args.last().unwrap()
    );
    Ok(output.stdout)
}
pub fn head(root: &Path) -> Result<String> {
    Ok(
        String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?
            .trim()
            .to_owned(),
    )
}
fn valid_command(argv: &[String]) -> bool {
    argv.first().is_some_and(|s| !s.trim().is_empty()) && argv.iter().all(|s| !s.contains('\0'))
}

// A numeric worker does not call a project proposer. It still must not
// recommend a patch against a manifest that CLI measurement would reject.
fn valid_metadata(raw: &Value) -> bool {
    let text = |s: &str| (1..=2000).contains(&s.trim().encode_utf16().count());
    raw["title"].as_str().is_some_and(text)
        && raw
            .get("objective")
            .is_none_or(|v| v.as_str().is_some_and(|s| s.encode_utf16().count() <= 2000))
        && raw.get("ideas").is_none_or(|v| {
            v.as_array().is_some_and(|items| {
                items.len() <= 32 && items.iter().all(|item| item.as_str().is_some_and(text))
            })
        })
        && raw.get("propose").is_none_or(|v| {
            serde_json::from_value::<Vec<String>>(v.clone()).is_ok_and(|args| valid_command(&args))
        })
        && raw.get("proposalInputs").is_none_or(|v| {
            v.as_array().is_some_and(|files| {
                files
                    .iter()
                    .all(|p| p.as_str().is_some_and(|s| validate(s).is_ok()))
            })
        })
        && raw.get("volunteer").is_none_or(|v| {
            let fields: &[&str] = match v["kind"].as_str() {
                Some("source-ranking-v1") => &["corpus", "queries"],
                Some("linear-ranking-v1") => &["cases"],
                _ => return false,
            };
            fields.iter().all(|field| v[*field].is_string())
                && v.get("confirmation")
                    .is_none_or(|c| c.as_str().is_some_and(|s| !s.is_empty()))
                && v.as_object().is_some_and(|o| {
                    o.keys().all(|key| {
                        matches!(key.as_str(), "kind" | "confirmation")
                            || fields.contains(&key.as_str())
                    })
                })
        })
}

fn validate(path: &str) -> Result<()> {
    ensure!(
        !path.is_empty()
            && path.split('/').all(|p| !p.is_empty()
                && !p.starts_with('.')
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._- ".contains(&b)))
            && Path::new(path)
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
        "Unsafe path {path}"
    );
    Ok(())
}
struct JsNumbers;
impl serde_json::ser::Formatter for JsNumbers {
    fn write_f64<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        value: f64,
    ) -> std::io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format_finite(value).as_bytes())
    }
}

fn values(bytes: &[u8], scalar: bool) -> Result<Vec<f64>> {
    Ok(if scalar {
        vec![serde_json::from_slice::<f64>(bytes)?]
    } else {
        serde_json::from_slice(bytes)?
    })
}

impl Snapshot {
    pub fn numeric_json(&self, point: &[f64]) -> Result<String> {
        ensure!(
            point.len() == self.original.len() && point.iter().all(|v| v.is_finite()),
            "Invalid numeric solution"
        );
        let mut bytes = serde_json::Serializer::with_formatter(Vec::new(), JsNumbers);
        if self.scalar {
            point[0].serialize(&mut bytes)?;
        } else {
            point.serialize(&mut bytes)?;
        }
        Ok(String::from_utf8(bytes.into_inner())?)
    }

    // Same length-delimited file sequence as the AptLLM GitHub importer.
    pub fn fingerprint(&self) -> Result<String> {
        let c = &self.c;
        let mut state = Sha256::new();
        state.update(serde_json::to_vec(&(
            &c.solution,
            &c.evaluate,
            &c.direction,
            &c.metric,
        ))?);
        if let Some(validate) = &c.validate {
            state.update(serde_json::to_vec(
                &serde_json::json!({"validate": validate}),
            )?);
        }
        if let Some(subjects) = &c.subjects {
            state.update(b"{\"subjects\":");
            state.update(serde_json::to_vec(subjects)?);
            state.update(b"}");
        }
        if let Some(schema) = &c.receipt_schema {
            state.update(serde_json::to_vec(
                &serde_json::json!({"receiptSchema":schema}),
            )?);
        }
        if let Some(criteria) = &c.criteria {
            let mut rows = serde_json::Serializer::with_formatter(Vec::new(), JsNumbers);
            criteria.serialize(&mut rows)?;
            state.update(rows.into_inner());
        }
        for (path, data, hidden) in &self.files {
            if !hidden {
                state.update(serde_json::to_vec(&(path, data.len()))?);
                state.update(data);
            }
        }
        Ok(hex::encode(state.finalize()))
    }

    pub fn challenge(&self) -> &str {
        &self.name
    }

    // Match CLI v0.15.0, including JSON.stringify's formatting of fractional
    // tolerances, executable bits and the ordered bytes of the held-out inputs.
    pub fn confirmation_fingerprint(&self, benchmark: &str) -> Result<String> {
        let rule = &self.c.confirmation;
        let executable: Vec<_> = self
            .c
            .inputs
            .iter()
            .filter(|file| self.executable.contains(*file))
            .collect();
        let mut prefix = serde_json::Serializer::with_formatter(Vec::new(), JsNumbers);
        (
            "aptllm-local-confirmation-v1",
            benchmark,
            "open",
            self.c.timeout_ms,
            &rule.flag,
            &rule.guards,
            executable,
        )
            .serialize(&mut prefix)?;
        let mut state = Sha256::new();
        state.update(prefix.into_inner());
        for (name, bytes, held_out) in &self.files {
            if *held_out {
                state.update(serde_json::to_vec(&(
                    name,
                    bytes.len(),
                    self.executable.contains(name),
                ))?);
                state.update(bytes);
            }
        }
        Ok(hex::encode(state.finalize()))
    }

    pub fn load(root: &Path, name: &str) -> Result<Self> {
        validate(name)?;
        ensure!(
            name.len() <= 48
                && !name.starts_with('-')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && git(root, &["rev-parse", "--show-prefix"])?.len() <= 1,
            "Use a checkout root and one challenge name"
        );
        let revision = head(root)?;
        let mut executable = HashSet::new();
        let mut read = |path: &str| -> Result<Vec<u8>> {
            validate(path)?;
            let mode = git(root, &["ls-tree", &revision, "--", path])?;
            if mode.starts_with(b"100755 blob ") {
                executable.insert(path.to_owned());
            } else {
                ensure!(
                    mode.starts_with(b"100644 blob "),
                    "Expected a regular file: {path}"
                );
            }
            let spec = format!("{revision}:{path}");
            let size = String::from_utf8(git(root, &["cat-file", "-s", &spec])?)?
                .trim()
                .parse::<usize>()?;
            ensure!(size <= 8_388_608, "Oversize input");
            git(root, &["cat-file", "blob", &spec])
        };
        let config = if name == "default" {
            "aptllm.json".to_string()
        } else {
            format!("challenges/{name}/aptllm.json")
        };
        let manifest = read(&config)?;
        ensure!(manifest.len() <= 1_048_576, "Manifest exceeds 1 MiB");
        let raw: Value = serde_json::from_slice(&manifest)?;
        crate::decimal::check_controls(&manifest)?;
        let help = format!(
            "Use aptllm --challenge {name} check and aptllm --challenge {name} compare --base HEAD"
        );
        const FIELDS: &[&str] = &[
            "$schema",
            "metadata",
            "title",
            "objective",
            "ideas",
            "status",
            "direction",
            "metric",
            "solution",
            "inputs",
            "evaluate",
            "timeoutMs",
            "validate",
            "tests",
            "subjects",
            "receiptSchema",
            "volunteer",
            "criteria",
            "seeds",
            "propose",
            "proposalInputs",
            "bounds",
            "confirmation",
        ];
        ensure!(
            raw.as_object().is_some_and(|fields| fields
                .keys()
                .all(|k| FIELDS.contains(&k.as_str()) || k.starts_with("x-"))),
            "Unknown challenge field. Use validate for tests and confirmation.guards for held-out checks. Move custom annotations into metadata or an x- field."
        );
        ensure!(valid_metadata(&raw), "Invalid challenge metadata. {help}");
        for key in ["seeds", "tests"] {
            ensure!(
                raw.get(key).is_none(),
                "Unsupported scoring field {key}. {help}"
            );
        }
        ensure!(
            raw.get("status").is_none_or(|s| s == "open")
                && raw["evaluate"].is_array()
                && raw["inputs"].is_array()
                && raw
                    .get("validate")
                    .is_none_or(|v| v.is_array() && raw.get("volunteer").is_none()),
            "Unsupported execution profile, validation or status. {help}"
        );
        ensure!(
            ["criteria", "subjects", "receiptSchema"]
                .iter()
                .all(|k| raw.get(*k).is_none_or(|v| !v.is_null())),
            "Invalid scoring metadata"
        );
        let mut c: Challenge = serde_json::from_value(raw.clone()).map_err(|_| {
            anyhow::anyhow!(
                "Invalid numeric challenge. Check confirmation.flag, inputs and guards. {help}"
            )
        })?;
        c.validate_scoring(&raw)?;
        c.metric = c.metric.trim().into();
        ensure!(
            matches!(c.direction.as_str(), "min" | "max")
                && valid_command(&c.evaluate)
                && c.validate.as_deref().is_none_or(valid_command)
                && (1..=2_147_478_647).contains(&c.timeout_ms)
                && (1..=2000).contains(&c.metric.encode_utf16().count())
                && c.inputs.len() <= 64,
            "Invalid evaluation settings. {help}"
        );
        ensure!(
            matches!(c.confirmation.flag.as_str(), "--confirm" | "--confirmation"),
            "Invalid confirmation flag"
        );
        // Check before opening a journal, including for resumed searches and redrafts.
        ensure!(
            !c.evaluate
                .iter()
                .any(|arg| matches!(arg.split('=').next(), Some("--confirm" | "--confirmation"))),
            "Reserve confirmation for the selected candidate. Remove --confirm and --confirmation from evaluate."
        );
        let mut metrics = HashSet::new();
        for g in &c.confirmation.guards {
            ensure!(
                g.metric
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphabetic)
                    && g.metric
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && metrics.insert(g.metric.as_str())
                    && matches!(g.direction.as_str(), "min" | "max")
                    && g.tolerance >= 0.,
                "Invalid confirmation guard. Use a unique metric, direction and optional tolerance."
            );
        }
        ensure!(
            c.confirmation.inputs.len() <= 16,
            "Too many confirmation inputs"
        );
        // A numeric worker skips project proposers, but a declared proposal
        // input still cannot be held out from search.
        let mut fixed = vec![config, c.solution.to_ascii_lowercase()];
        fixed.extend(
            c.inputs
                .iter()
                .chain(&c.proposal_inputs)
                .map(|p| p.to_ascii_lowercase()),
        );
        for input in &c.confirmation.inputs {
            let path = input.to_ascii_lowercase();
            ensure!(
                validate(input).is_ok()
                    && !fixed.iter().any(|p| {
                        Path::new(p).starts_with(&path) || Path::new(&path).starts_with(p)
                    }),
                "Confirmation inputs must be valid and distinct from search files and one another."
            );
            fixed.push(path);
        }
        let original_bytes = read(&c.solution)?;
        ensure!(original_bytes.len() <= 262144, "Oversize solution");
        let scalar = serde_json::from_slice::<Value>(&original_bytes)?.is_number();
        let original =
            values(&original_bytes, scalar).context("Expected a numeric JSON value or array")?;
        ensure!(
            (1..=64).contains(&original.len()),
            "Expected 1 to 64 values"
        );
        let mut paths = HashSet::from([c.solution.to_ascii_lowercase()]);
        let mut files = vec![];
        for (holdout, list) in [(false, &c.inputs), (true, &c.confirmation.inputs)] {
            let mut total = 0;
            for p in list {
                ensure!(
                    paths.insert(p.to_ascii_lowercase()),
                    "Duplicate or excessive inputs"
                );
                let bytes = read(p)?;
                total += bytes.len();
                if !holdout {
                    ensure!(
                        bytes.len() <= 1_048_576 && total + manifest.len() <= 8_388_608,
                        "Fixed inputs exceed 1 MiB per file or 8 MiB including the manifest"
                    );
                }
                ensure!(
                    total + if holdout { 0 } else { original_bytes.len() } <= 8_388_608,
                    "Input budget exceeded"
                );
                files.push((p.clone(), bytes, holdout));
            }
        }
        Ok(Self {
            revision,
            name: name.to_owned(),
            c,
            original,
            original_bytes,
            scalar,
            executable,
            files,
        })
    }

    pub async fn baseline(&self, holdout: bool) -> Result<(f64, Value)> {
        self.checked(&self.original_bytes, holdout)
            .await?
            .context("Baseline validation failed. Score withheld.")
    }

    pub async fn proposal(&self, point: &[f64]) -> Result<Option<(f64, Value)>> {
        self.checked(self.numeric_json(point)?.as_bytes(), false)
            .await
    }

    pub async fn measure(&self, point: &[f64], holdout: bool) -> Result<(f64, Value)> {
        self.checked(self.numeric_json(point)?.as_bytes(), holdout)
            .await?
            .context("Candidate validation failed. Score withheld.")
    }

    // Only a failed validation returns None. A missing program, timeout or
    // broken evaluator interrupts the run instead of ranking partial evidence.
    async fn checked(&self, candidate: &[u8], holdout: bool) -> Result<Option<(f64, Value)>> {
        if let Some(declared) = &self.c.bounds {
            crate::Grid(declared.clone()).encode(&values(candidate, self.scalar)?)?;
        }
        if let Some(argv) = &self.c.validate {
            let (ok, _) = self
                .execute(candidate, argv, false)
                .await
                .context("Validation failed to run")?;
            if !ok {
                return Ok(None);
            }
        }
        let (ok, bytes) = self
            .execute(candidate, &self.c.evaluate, holdout)
            .await
            .context("Evaluation failed to run")?;
        ensure!(ok, "Evaluator failed: {}", self.c.evaluate[0]);
        let data: Value = serde_json::from_slice(&bytes)?;
        let score = self.c.score(&data, holdout)?;
        Ok(Some((score, data["metrics"].clone())))
    }

    async fn execute(
        &self,
        candidate: &[u8],
        argv: &[String],
        holdout: bool,
    ) -> Result<(bool, Vec<u8>)> {
        let tmp = tempfile::tempdir()?;
        let save = |p: &str, data: &[u8]| -> Result<()> {
            let path = tmp.path().join(p);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(&path, data)?;
            if self.executable.contains(p) {
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        };
        for (p, data, hidden) in &self.files {
            if !hidden || holdout {
                save(p, data)?;
            }
        }
        save(&self.c.solution, candidate)?;
        let mut command = tokio::process::Command::new(&argv[0]);
        command.args(&argv[1..]);
        if holdout {
            command.arg(&self.c.confirmation.flag);
        }
        command.env_clear().env("LANG", "C");
        if let Some(bin) = std::env::var_os("PMETAL_BIN") {
            command.env("PMETAL_BIN", bin);
        }
        let mut child = command
            .current_dir(tmp.path())
            .env("HOME", tmp.path())
            .env("APTLLM_CHALLENGE", &self.name)
            .env("TMPDIR", tmp.path())
            .env("PATH", executable_path(&self.c.inputs)?)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let _group = Group(child.id().unwrap() as i32);
        let mut bytes = vec![];
        let task = async {
            child
                .stdout
                .take()
                .unwrap()
                .take(1048577)
                .read_to_end(&mut bytes)
                .await?;
            ensure!(bytes.len() <= 1048576, "Oversize command output");
            let status = child.wait().await?;
            ensure!(status.code().is_some(), "Command interrupted");
            Ok::<_, anyhow::Error>(status.success())
        };
        let ok = timeout(Duration::from_millis(self.c.timeout_ms), task)
            .await
            .context("Command timeout")??;
        Ok((ok, bytes))
    }
}

// Resolve rustup before HOME is replaced by the disposable evaluation directory.
fn executable_path(inputs: &[String]) -> Result<std::ffi::OsString> {
    let path = std::env::var_os("PATH").context("PATH required")?;
    if inputs.iter().any(|s| s.ends_with(".rs"))
        && let Ok(output) = Command::new("rustup").args(["which", "rustc"]).output()
        && output.status.success()
    {
        let compiler = String::from_utf8(output.stdout)?;
        if let Some(bin) = Path::new(compiler.trim()).parent() {
            return Ok(std::env::join_paths(
                std::iter::once(bin.to_path_buf()).chain(std::env::split_paths(&path)),
            )?);
        }
    }
    Ok(path)
}
struct Group(i32);
impl Drop for Group {
    fn drop(&mut self) {
        // The child started in its own process group. Reap any compiler/evaluator descendants on cancellation.
        unsafe {
            libc::kill(-self.0, libc::SIGKILL);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_paths() {
        for p in ["/tmp/name", "../x", "a//b", "foo/.git/index", "./a", ""] {
            assert!(validate(p).is_err())
        }
        assert!(validate("src/search.rs").is_ok());
    }
}
