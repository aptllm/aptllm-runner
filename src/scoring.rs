//! Contract checks shared by native search, replay and verification packets.
use crate::snapshot::{Challenge, Guard};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Subject {
    kind: String,
    id: String,
    revision: String,
}

// Keep declaration order in step with the CLI fingerprint, and preserve the
// difference between an omitted scale and an explicit scale of one.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Criterion {
    name: String,
    direction: String,
    weight: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    scale: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<f64>,
}

fn label(text: &str) -> bool {
    let word = |x: u8| x == b'_' || x.is_ascii_alphanumeric();
    (1..=200).contains(&text.len())
        && word(text.as_bytes()[0])
        && text.bytes().all(|b| word(b) || b"./:@+-".contains(&b))
}

impl Challenge {
    pub fn validate_scoring(&self, raw: &Value) -> Result<()> {
        if let Some(list) = &self.subjects {
            let mut seen = HashSet::new();
            ensure!(
                (1..=16).contains(&list.len())
                    && list.iter().all(|s| {
                        matches!(
                            s.kind.as_str(),
                            "repository" | "project" | "model" | "dataset" | "runtime"
                        ) && label(&s.id)
                            && label(&s.revision)
                            && seen.insert((&s.kind, &s.id))
                    }),
                "Invalid subjects"
            );
        }
        if let Some(schema) = &self.receipt_schema {
            ensure!(label(schema), "Invalid receipt schema");
        }
        if let Some(list) = &self.criteria {
            let mut names = HashSet::new();
            ensure!(
                (1..=32).contains(&list.len()) && list.iter().any(|c| c.weight > 0.),
                "Expected weighted criteria"
            );
            for (idx, c) in list.iter().enumerate() {
                let limits = &raw["criteria"][idx];
                ensure!(
                    (1..=64).contains(&c.name.len())
                        && c.name.as_bytes()[0].is_ascii_alphabetic()
                        && c.name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                        && names.insert(&c.name)
                        && matches!(c.direction.as_str(), "min" | "max")
                        && c.weight >= 0.
                        && c.scale.unwrap_or(1.) > 0.
                        && c.min.zip(c.max).is_none_or(|(lo, hi)| lo <= hi)
                        && ["min", "max", "scale"]
                            .iter()
                            .all(|k| limits.get(k).is_none_or(Value::is_number)),
                    "Invalid criterion"
                );
            }
        }
        Ok(())
    }

    pub fn score(&self, data: &Value, holdout: bool) -> Result<f64> {
        if let Some(schema) = &self.receipt_schema {
            let receipt = data["receipt"]
                .as_str()
                .filter(|s| s.len() <= 262144)
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            ensure!(
                receipt.is_some_and(|r| r["schema"].as_str() == Some(schema.as_str())),
                "Invalid receipt"
            );
        }
        let Some(list) = &self.criteria else {
            return data["score"]
                .as_f64()
                .filter(|s| s.is_finite())
                .context("Expected a finite score");
        };
        let metrics = data["metrics"].as_object().context("Expected metrics")?;
        let mut names: HashSet<_> = list.iter().map(|c| c.name.as_str()).collect();
        if holdout {
            names.extend(self.confirmation.guards.iter().map(|g| g.metric.as_str()));
        }
        ensure!(
            names.len() == metrics.len()
                && names
                    .iter()
                    .all(|name| metrics.get(*name).is_some_and(Value::is_number)),
            "Metric mismatch"
        );
        let mut total = 0.;
        for c in list {
            let v = metrics[&c.name]
                .as_f64()
                .context("Expected a finite criterion")?;
            ensure!(
                c.min.is_none_or(|m| v >= m) && c.max.is_none_or(|m| v <= m),
                "Criterion outside declared bounds: {}",
                c.name
            );
            if c.weight > 0. {
                let sign = if self.direction == c.direction {
                    1.
                } else {
                    -1.
                };
                total += sign * (v / c.scale.unwrap_or(1.)) * c.weight;
            }
        }
        ensure!(total.is_finite(), "Nonfinite composite");
        Ok(total)
    }

    // Development has no tolerance. A matching confirmation guard can
    // tolerate a small loss only on the held-out comparison.
    pub fn guards(&self, holdout: bool) -> Vec<Guard> {
        let mut guards = if holdout {
            self.confirmation.guards.clone()
        } else {
            vec![]
        };
        for c in self.criteria.iter().flatten() {
            if !guards
                .iter()
                .any(|g| g.metric == c.name && g.direction == c.direction)
            {
                guards.push(Guard {
                    metric: c.name.clone(),
                    direction: c.direction.clone(),
                    tolerance: 0.,
                });
            }
        }
        guards
    }
}
