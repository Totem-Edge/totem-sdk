use serde_json::Value;
use sha3::{Digest, Sha3_256};
use std::cmp::Ordering;
use std::collections::HashMap;

pub const CANONICAL_ENCODING_VERSION: u16 = 1;

fn encode_version(version: u16) -> [u8; 2] {
    [(version >> 8) as u8, version as u8]
}

fn encode_domain(domain: &str) -> Vec<u8> {
    domain.as_bytes().to_vec()
}

/// RFC 8785 / ECMAScript orders keys by UTF-16 code units, not UTF-8 bytes.
fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{}\"", value))
}

/// ECMAScript `Number::toString` formatting (used by `JSON.stringify`).
///
/// `serde_json`'s ryu formatter differs on `.0`, `-0`, the 1e21 threshold and
/// small-exponent threshold; normalise its shortest digits to ES6 rules.
fn format_js_number(number: &serde_json::Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(integer) = number.as_u64() {
        return integer.to_string();
    }
    match number.as_f64() {
        Some(float) => format_js_f64(float),
        None => number.to_string(),
    }
}

fn format_js_f64(float: f64) -> String {
    if !float.is_finite() {
        return "null".to_string();
    }
    if float == 0.0 {
        return "0".to_string();
    }
    let negative = float < 0.0;
    let magnitude = float.abs();
    let raw = serde_json::Number::from_f64(magnitude)
        .map(|n| n.to_string())
        .unwrap_or_else(|| magnitude.to_string());
    let (mantissa, exponent) = match raw.split_once('e') {
        Some((mantissa, exp)) => (mantissa, exp.parse::<i32>().unwrap_or(0)),
        None => (raw.as_str(), 0),
    };
    let (integer_part, fraction_part) = match mantissa.split_once('.') {
        Some((int_part, frac_part)) => (int_part, frac_part),
        None => (mantissa, ""),
    };
    let all_digits = format!("{}{}", integer_part, fraction_part);
    let leading_zeros = all_digits.chars().take_while(|c| *c == '0').count();
    let digits = all_digits[leading_zeros..].trim_end_matches('0');
    let n = integer_part.len() as i32 - leading_zeros as i32 + exponent;
    let k = digits.len() as i32;

    let body = if k <= n && n <= 21 {
        let mut out = digits.to_string();
        out.push_str(&"0".repeat((n - k) as usize));
        out
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        format!("{}.{}", &digits[..split], &digits[split..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let exp = n - 1;
        let mantissa = if k == 1 {
            digits.to_string()
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!(
            "{}e{}{}",
            mantissa,
            if exp >= 0 { "+" } else { "" },
            exp
        )
    };

    if negative {
        format!("-{}", body)
    } else {
        body
    }
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&format_js_number(number)),
        Value::String(text) => out.push_str(&json_string(text)),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(object) => {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort_by(|a, b| utf16_cmp(a, b));
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&json_string(key));
                out.push(':');
                if let Some(item) = object.get(*key) {
                    write_canonical_json(item, out);
                }
            }
            out.push('}');
        }
    }
}

fn canonical_payload_json(payload: &HashMap<String, Value>) -> String {
    let mut out = String::new();
    let object = Value::Object(
        payload
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    );
    write_canonical_json(&object, &mut out);
    out
}

pub fn canonical_serialize(
    domain: &str,
    payload: &HashMap<String, Value>,
    version: u16,
) -> Vec<u8> {
    let json = canonical_payload_json(payload);
    let json_bytes = json.as_bytes();

    let version_bytes = encode_version(version);
    let domain_bytes = encode_domain(domain);

    let mut result = Vec::with_capacity(2 + domain_bytes.len() + json_bytes.len());
    result.extend_from_slice(&version_bytes);
    result.extend_from_slice(&domain_bytes);
    result.extend_from_slice(json_bytes);
    result
}

pub fn canonical_hash(
    domain: &str,
    payload: &HashMap<String, Value>,
    version: u16,
) -> String {
    let serialized = canonical_serialize(domain, payload, version);
    let mut hasher = Sha3_256::new();
    hasher.update(&serialized);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn payload(value: Value) -> HashMap<String, Value> {
        match value {
            Value::Object(map) => map.into_iter().collect(),
            _ => panic!("test payload must be an object"),
        }
    }

    fn canonical(value: Value) -> String {
        canonical_payload_json(&payload(value))
    }

    #[test]
    fn preserves_null_object_fields_and_matches_ts_hash() {
        let value = json!({
            "policyId": "pol-1",
            "version": 1,
            "active": true,
            "note": null
        });
        assert_eq!(
            canonical(value.clone()),
            r#"{"active":true,"note":null,"policyId":"pol-1","version":1}"#
        );
        assert_eq!(
            canonical_hash("MANF", &payload(value), 1),
            "0a33bd0046880125e897e3bd8a251fd85a8e24e78cc695bf84ecc1c25241881c"
        );
    }

    #[test]
    fn sorts_object_keys_by_utf16_code_units() {
        let value = json!({
            "a": 1,
            "z": 2,
            "\u{e000}": 3,
            "\u{10000}": 4
        });
        assert_eq!(
            canonical(value),
            "{\"a\":1,\"z\":2,\"\u{10000}\":4,\"\u{e000}\":3}"
        );
    }

    #[test]
    fn matches_js_string_escaping_and_unicode() {
        let value = json!({
            "s": "quote\" backslash\\ slash/ ctrl:\u{0008}\u{000c}\n\r\t\u{0000}\u{000b}\u{001f}",
            "u": "café 😀 中"
        });
        assert_eq!(
            canonical(value),
            "{\"s\":\"quote\\\" backslash\\\\ slash/ ctrl:\\b\\f\\n\\r\\t\\u0000\\u000b\\u001f\",\"u\":\"café 😀 中\"}"
        );
    }

    #[test]
    fn matches_js_number_formatting() {
        let value = json!({
            "one": 1.0,
            "decimal": 1.5,
            "fraction": -0.125,
            "expLarge": 1e21,
            "expThreshold": 1e20,
            "small": 1e-7,
            "smallThreshold": 1e-6,
            "negativeZero": -0.0
        });
        assert_eq!(
            canonical(value),
            "{\"decimal\":1.5,\"expLarge\":1e+21,\"expThreshold\":100000000000000000000,\"fraction\":-0.125,\"negativeZero\":0,\"one\":1,\"small\":1e-7,\"smallThreshold\":0.000001}"
        );
    }
}
