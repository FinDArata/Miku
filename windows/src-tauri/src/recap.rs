// The coding history an earlier Miku recorded (recap.json). Nothing writes it
// any more; it is only read, to tell a returning user from a new one. The file
// is never changed or removed.

use std::path::Path;

use serde_json::Value;

use crate::platform;

/// A larger recap.json was not written by us.
const MAX_FILE_BYTES: u64 = 16 << 20;

fn used(path: &Path) -> bool {
    if !std::fs::metadata(path).is_ok_and(|m| m.len() <= MAX_FILE_BYTES) {
        return false;
    }
    let history: Option<Value> = std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok());
    history.is_some_and(|h| ["turns", "decisions"].iter().any(|k| h[k].as_array().is_some_and(|a| !a.is_empty())))
}

#[tauri::command]
pub async fn recap_used() -> bool {
    used(&platform::local_dir().join("recap.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_history_counts_and_is_left_as_it_was() {
        let path = std::env::temp_dir().join(format!("miku-recap-{}.json", std::process::id()));
        assert!(!used(&path), "no file");
        for (json, want) in [
            (r#"{"turns":[{}],"decisions":[]}"#, true),
            (r#"{"turns":[],"decisions":[{}]}"#, true),
            (r#"{"turns":[],"decisions":[]}"#, false),
            ("not json", false),
        ] {
            std::fs::write(&path, json).unwrap();
            assert_eq!(used(&path), want, "{json}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), json);
        }
        std::fs::remove_file(&path).unwrap();
    }
}
