//! Embeddings for the semantic half of memory search.
//!
//! Text becomes a vector on one of the local servers the user already
//! connected for chat (Ollama, LM Studio, an OpenAI-compatible server). It
//! never goes to a cloud provider: memory is the one thing this app promises
//! stays on the machine, so a server whose address is not this computer is
//! skipped, however the user configured it. When no local server or model is
//! set the caller falls back to lexical search, which is the whole of search
//! without this file.

use std::time::Duration;

use serde_json::{json, Value};

use crate::net;
use crate::settings::Settings;

/// One request carries a batch small enough for a local model to answer in a
/// breath, so indexing a day's worth of notes is a handful of calls.
pub const EMBED_BATCH: usize = 8;

/// The embedding model named in Settings. Empty means semantic search is off.
pub fn model(settings: &Settings) -> Option<String> {
    let name = settings.memory_embed_model.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// The servers worth asking, the chat provider first: the user has already
/// connected them, so no new setting is needed to find them.
fn candidates(settings: &Settings) -> Vec<crate::local_chat::Server> {
    let order: &[&str] = match settings.chat_provider.as_str() {
        "ollama" => &["ollama", "lmstudio", "custom"],
        "lmstudio" => &["lmstudio", "ollama", "custom"],
        "custom" => &["custom", "ollama", "lmstudio"],
        _ => &["ollama", "lmstudio", "custom"],
    };
    let mut out = Vec::new();
    for id in order {
        if let Some(server) = crate::local_chat::server(settings, id) {
            if server.url.trim().is_empty() {
                continue;
            }
            // Only this machine. A "custom" provider can be a remote gateway
            // (OpenRouter and the like); memory text must never be sent there.
            let local = net::normalise_server_url(&server.url)
                .is_ok_and(|base| net::is_loopback_url(&base));
            if local {
                out.push(server);
            }
        }
    }
    out
}

fn bearer(key: Option<&str>) -> String {
    format!(
        "Bearer {}",
        key.filter(|k| !k.is_empty()).unwrap_or("ollama")
    )
}

/// Reads an OpenAI-style embeddings answer: `{"data":[{"embedding":[...]}]}`.
/// Ollama's `/v1/embeddings` and LM Studio both speak it.
pub fn parse_embeddings(bytes: &[u8]) -> Result<Vec<Vec<f32>>, String> {
    let body: Value = serde_json::from_slice(bytes)
        .map_err(|_| "The embedding server did not answer with JSON.".to_string())?;
    let data = body
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "The embedding server did not return embeddings.".to_string())?;
    let mut out = Vec::with_capacity(data.len());
    for item in data {
        let arr = item
            .get("embedding")
            .and_then(Value::as_array)
            .ok_or_else(|| "The embedding server did not return embeddings.".to_string())?;
        let vec: Vec<f32> = arr
            .iter()
            .filter_map(Value::as_f64)
            .map(|v| v as f32)
            .collect();
        if vec.is_empty() {
            return Err("The embedding server returned an empty embedding.".to_string());
        }
        out.push(vec);
    }
    if out.is_empty() {
        return Err("The embedding server returned no embeddings.".to_string());
    }
    Ok(out)
}

async fn request(
    settings: &Settings,
    model: &str,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    let servers = candidates(settings);
    if servers.is_empty() {
        return Err("No local model server is connected. Connect Ollama or LM Studio in Settings first.".to_string());
    }
    let mut last_error = String::from("The embedding server could not be reached.");
    for server in servers {
        let Ok(base) = net::normalise_server_url(&server.url) else {
            continue;
        };
        // Belt and braces: never POST memory text off this computer.
        if !net::is_loopback_url(&base) {
            continue;
        }
        let sent = net::client(&base)
            .post(net::join(&base, "v1/embeddings"))
            .timeout(Duration::from_secs(90))
            .header("Authorization", bearer(server.key.as_deref()))
            .json(&json!({ "model": model, "input": texts }))
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            Err(_) => {
                last_error = format!(
                    "Cannot reach the local server at {}.",
                    base.as_str().trim_end_matches('/')
                );
                continue;
            }
        };
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let detail = net::error_detail(&net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default());
            last_error = if detail.is_empty() {
                format!("The embedding server answered {status} for model {model}.")
            } else {
                format!("The embedding server answered {status} for model {model}: {detail}")
            };
            continue;
        }
        let bytes = net::read_capped(response, net::MAX_BODY).await?;
        match parse_embeddings(&bytes) {
            Ok(vecs) if vecs.len() == texts.len() => return Ok(vecs),
            Ok(_) => {
                last_error = "The embedding server returned the wrong number of embeddings.".into();
            }
            Err(err) => last_error = err,
        }
    }
    Err(last_error)
}

/// Text → vectors, one per input, from the named local model.
pub async fn embed(
    settings: &Settings,
    model: &str,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    request(settings, model, texts).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_openai_style_answer_is_read_as_vectors() {
        let body = br#"{"data":[{"embedding":[0.5,-1,2]},{"embedding":[3,4,5]}]}"#;
        let vecs = parse_embeddings(body).unwrap();
        assert_eq!(vecs.len(), 2);
        assert_eq!(vecs[0], vec![0.5, -1.0, 2.0]);
        assert_eq!(vecs[1], vec![3.0, 4.0, 5.0]);
    }

    #[test]
    fn a_refusal_or_an_empty_answer_is_an_error() {
        assert!(parse_embeddings(b"not json").is_err());
        assert!(parse_embeddings(br#"{"error":"model not found"}"#).is_err());
        assert!(parse_embeddings(br#"{"data":[]}"#).is_err());
        assert!(parse_embeddings(br#"{"data":[{"embedding":[]}]}"#).is_err());
        assert!(parse_embeddings(br#"{"data":[{"index":0}]}"#).is_err());
    }

    #[test]
    fn the_model_is_only_used_when_named() {
        let mut settings = Settings::default();
        assert_eq!(model(&settings), None);
        settings.memory_embed_model = "  ".into();
        assert_eq!(model(&settings), None);
        settings.memory_embed_model = " nomic-embed-text ".into();
        assert_eq!(model(&settings).as_deref(), Some("nomic-embed-text"));
    }

    #[test]
    fn only_connected_local_servers_are_asked() {
        let mut settings = Settings::default();
        // Nothing connected yet: no candidate.
        assert!(candidates(&settings).is_empty());
        settings.ollama_url = "http://127.0.0.1:11434".into();
        settings.lmstudio_url = "http://127.0.0.1:1234/v1".into();
        // The chat provider is asked first.
        settings.chat_provider = "lmstudio".into();
        let ids: Vec<&str> = candidates(&settings).iter().map(|s| s.name).collect();
        assert_eq!(ids, vec!["LM Studio", "Ollama"]);
        settings.chat_provider = "anthropic".into();
        let ids: Vec<&str> = candidates(&settings).iter().map(|s| s.name).collect();
        assert_eq!(ids, vec!["Ollama", "LM Studio"]);
    }

    #[test]
    fn a_remote_server_is_never_asked_for_an_embedding() {
        let mut settings = Settings::default();
        // A custom provider pointing at a cloud gateway: not a candidate.
        settings.custom_url = "https://openrouter.ai/api".into();
        settings.chat_provider = "custom".into();
        assert!(candidates(&settings).is_empty());

        // A local custom server is fine.
        settings.custom_url = "http://localhost:8080/v1".into();
        let ids: Vec<&str> = candidates(&settings).iter().map(|s| s.name).collect();
        assert_eq!(ids, vec!["OpenAI-compatible server"]);

        // ...and so is a LAN address that is not this machine: still skipped.
        settings.custom_url = "http://192.168.1.50:8080".into();
        assert!(candidates(&settings).is_empty());
    }
}
