use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Component, Path},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{io::AsyncReadExt, time::timeout};

#[derive(Deserialize)]
pub struct Guard {
    pub metric: String,
    pub direction: String,
    #[serde(default)]
    pub tolerance: f64,
}
#[derive(Deserialize)]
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
    #[serde(default)]
    pub ideas: Vec<String>,
    inputs: Vec<String>,
    evaluate: Vec<String>,
    timeout_ms: u64,
    pub confirmation: Confirmation,
    pub bounds: Option<Vec<[f64; 3]>>,
}
pub struct Snapshot {
    pub revision: String,
    pub c: Challenge,
    pub original: Vec<f64>,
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
pub fn numeric_json(point: &[f64]) -> Result<String> {
    let numbers: Vec<Value> = point
        .iter()
        .map(|x| {
            if x.fract() == 0. && x.abs() <= 9e15 {
                Value::from(*x as i64)
            } else {
                Value::from(*x)
            }
        })
        .collect();
    Ok(serde_json::to_string(&numbers)?)
}
impl Snapshot {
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
        for (path, data, hidden) in &self.files {
            if !hidden {
                state.update(serde_json::to_vec(&(path, data.len()))?);
                state.update(data);
            }
        }
        Ok(hex::encode(state.finalize()))
    }

    pub fn load(root: &Path, name: &str) -> Result<Self> {
        validate(name)?;
        ensure!(
            !name.contains('/') && git(root, &["rev-parse", "--show-prefix"])?.len() <= 1,
            "Use a checkout root and one challenge name"
        );
        let revision = head(root)?;
        let read = |path: &str| -> Result<Vec<u8>> {
            validate(path)?;
            let spec = format!("{revision}:{path}");
            let size = String::from_utf8(git(root, &["cat-file", "-s", &spec])?)?
                .trim()
                .parse::<usize>()?;
            ensure!(size <= 8_388_608, "Oversize input");
            git(root, &["cat-file", "blob", &spec])
        };
        let raw: Value = serde_json::from_slice(&read(&format!("challenges/{name}/aptllm.json"))?)?;
        for key in ["criteria", "seeds", "receiptSchema", "subjects"] {
            ensure!(raw.get(key).is_none(), "Unsupported scoring field {key}");
        }
        let c: Challenge = serde_json::from_value(raw)?;
        ensure!(
            matches!(c.direction.as_str(), "min" | "max")
                && !c.evaluate.is_empty()
                && c.timeout_ms > 0,
            "Invalid evaluation settings"
        );
        ensure!(
            matches!(c.confirmation.flag.as_str(), "--confirm" | "--confirmation"),
            "Invalid confirmation flag"
        );
        for g in &c.confirmation.guards {
            ensure!(
                matches!(g.direction.as_str(), "min" | "max") && g.tolerance >= 0.,
                "Invalid guard"
            );
        }
        let original: Vec<f64> =
            serde_json::from_slice(&read(&c.solution)?).context("Expected numeric JSON array")?;
        let mut paths = HashSet::from([c.solution.clone()]);
        let mut files = vec![];
        let mut total = 0;
        for (holdout, list) in [(false, &c.inputs), (true, &c.confirmation.inputs)] {
            for p in list {
                ensure!(
                    paths.insert(p.clone()) && paths.len() <= 129,
                    "Duplicate or excessive inputs"
                );
                let bytes = read(p)?;
                total += bytes.len();
                ensure!(total <= 8_388_608, "Input budget exceeded");
                files.push((p.clone(), bytes, holdout));
            }
        }
        Ok(Self {
            revision,
            c,
            original,
            files,
        })
    }
    pub async fn measure(&self, point: &[f64], holdout: bool) -> Result<(f64, Value)> {
        let tmp = tempfile::tempdir()?;
        let save = |p: &str, data: &[u8]| -> Result<()> {
            let path = tmp.path().join(p);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, data)?;
            Ok(())
        };
        for (p, data, hidden) in &self.files {
            if !hidden || holdout {
                save(p, data)?;
            }
        }
        save(&self.c.solution, numeric_json(point)?.as_bytes())?;
        let mut command = tokio::process::Command::new(&self.c.evaluate[0]);
        command.args(&self.c.evaluate[1..]);
        if holdout {
            command.arg(&self.c.confirmation.flag);
        }
        let mut child = command
            .current_dir(tmp.path())
            .env_clear()
            .env("HOME", tmp.path())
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
            ensure!(bytes.len() <= 1048576, "Oversize evaluator output");
            ensure!(
                child.wait().await?.success(),
                "Evaluator failed: {}",
                self.c.evaluate[0]
            );
            Ok::<_, anyhow::Error>(())
        };
        timeout(Duration::from_millis(self.c.timeout_ms), task)
            .await
            .context("Evaluator timeout")??;
        let data: Value = serde_json::from_slice(&bytes)?;
        let score = data["score"].as_f64().context("Expected a finite score")?;
        if !score.is_finite() {
            bail!("Nonfinite score")
        }
        Ok((score, data["metrics"].clone()))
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
