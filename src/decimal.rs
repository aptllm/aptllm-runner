//! Match the CLI's decimal controls and inclusive guard boundaries.
//! The evaluator speaks JSON. Compare what was printed rather than the
//! binary result of subtracting two floating-point scores.
use anyhow::{Result, ensure};
use serde_json::value::RawValue;
use std::collections::HashMap;

#[derive(PartialEq)]
struct Decimal {
    negative: bool,
    digits: String,
    power: i32,
}

// Input is either a validated JSON number or the shortest finite JS spelling.
fn decimal(text: &str) -> Option<Decimal> {
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
    let (whole, fraction) = mantissa
        .trim_start_matches('-')
        .split_once('.')
        .unwrap_or((mantissa.trim_start_matches('-'), ""));
    let combined = format!("{whole}{fraction}");
    let nonzero = combined.trim_start_matches('0');
    if nonzero.is_empty() {
        return Some(Decimal {
            negative: false,
            digits: "0".into(),
            power: 0,
        });
    }
    let digits = nonzero.trim_end_matches('0');
    let power = exponent
        .parse::<i32>()
        .ok()?
        .checked_sub(fraction.len() as i32)?
        .checked_add((nonzero.len() - digits.len()) as i32)?;
    Some(Decimal {
        negative: text.starts_with('-'),
        digits: digits.into(),
        power,
    })
}

fn printed(value: f64) -> Decimal {
    decimal(ryu_js::Buffer::new().format_finite(value))
        .expect("a finite f64 has a bounded decimal power")
}

// The manifest has already passed serde_json's size and nesting checks.
// Preserve the original spelling only where numbers affect execution.
pub fn check_controls(manifest: &[u8]) -> Result<()> {
    let fields: HashMap<String, &RawValue> = serde_json::from_slice(manifest)?;
    for field in [
        "bounds",
        "confirmation",
        "criteria",
        "evaluate",
        "seeds",
        "volunteer",
    ] {
        let Some(raw) = fields.get(field) else {
            continue;
        };
        let mut pending = vec![*raw];
        while let Some(value) = pending.pop() {
            let text = value.get();
            match text.as_bytes()[0] {
                b'{' => pending.extend(
                    serde_json::from_str::<HashMap<String, &RawValue>>(text)?.into_values(),
                ),
                b'[' => pending.extend(serde_json::from_str::<Vec<&RawValue>>(text)?),
                b'-' | b'0'..=b'9' => {
                    let number = text.parse::<f64>()?;
                    ensure!(
                        number.is_finite() && decimal(text) == Some(printed(number)),
                        "A number in aptllm.json ({field}) would round. Use a finite decimal that round-trips exactly."
                    );
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// Is a - b strictly above the permitted loss? Only finite f64 spellings enter
/// this calculation, so the number of decimal places is bounded even when
/// comparing a large score with the smallest nonzero guard.
pub fn exceeds(a: f64, b: f64, limit: f64) -> bool {
    let terms = [(printed(a), 1i16), (printed(b), -1), (printed(limit), -1)];
    let low = terms.iter().map(|(d, _)| d.power).min().unwrap();
    let high = terms
        .iter()
        .map(|(d, _)| d.power + d.digits.len() as i32)
        .max()
        .unwrap();
    let mut columns = vec![0i16; (high - low) as usize];
    for (d, sign) in terms {
        let start = (d.power - low) as usize;
        for (i, digit) in d.digits.bytes().rev().enumerate() {
            columns[start + i] += i16::from(digit - b'0') * if d.negative { -sign } else { sign };
        }
    }
    // Euclidean division keeps each remainder in 0..9. A final borrow
    // means a negative result, even when the lower digits are non-zero.
    let mut carry = 0;
    let mut nonzero = false;
    for column in columns {
        let value = column + carry;
        nonzero |= value.rem_euclid(10) != 0;
        carry = value.div_euclid(10);
    }
    carry > 0 || (carry == 0 && nonzero)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_extremes_and_exact_ties() {
        assert!(exceeds(f64::MAX, -f64::MAX, f64::MAX));
        assert!(!exceeds(f64::MAX, 0., f64::MAX));
        assert!(!exceeds(-0.7, -0.8, 0.1));
        assert!(exceeds(-0.7, -0.8000000000000002, 0.1));
        assert!(!exceeds(0.2, 0.3, 0.));
    }
    #[test]
    fn quoted_labels_and_annotations_do_not_change_numeric_controls() {
        assert!(check_controls(br#"{"bounds":[[0,1,1.0E-1]],"metadata":{"a":9007199254740993},"evaluate":["x","1e-800"]}"#).is_ok());
        for input in ["9007199254740993", "1.0000000000000000001", "1e-800"] {
            let s = format!(r#"{{"confirmation":{{"guards":[{{"tolerance":{input}}}]}}}}"#);
            assert!(check_controls(s.as_bytes()).is_err());
        }
    }
}
