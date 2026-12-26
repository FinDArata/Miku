// Which AI answers Miku's own questions (memory, notes, routines, mail): the
// provider picked in Settings, its model, and the list each one offers. Each wire
// format lives in its module: claude.rs (Anthropic), openai_compat.rs (OpenAI,
// Google AI, OpenRouter) and local_chat.rs (Ollama, LM Studio, any
// OpenAI-compatible server).
//
// API keys never leave the credential store.

use serde::Serialize;

use crate::settings::Settings;
use crate::{claude, cli_relay, local_chat, openai_compat, secrets};

pub const ANTHROPIC: &str = "anthropic";

/// A model a provider offers, for the picker in the chat view.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
}

// ── Conversation ──────────────────────────────────────────────────────────────

// ── System prompt ─────────────────────────────────────────────────────────────

// ── Which provider ────────────────────────────────────────────────────────────

/// The model chosen for `provider`, or its default.
pub fn model_for(settings: &Settings, provider: &str) -> String {
    if provider == ANTHROPIC {
        let m = settings.model.trim();
        return if m.is_empty() { claude::DEFAULT_MODEL.to_string() } else { m.to_string() };
    }
    settings
        .chat_models
        .get(provider)
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .or_else(|| openai_compat::provider(provider).map(|p| p.default_model.to_string()))
        .unwrap_or_default()
}

/// One shot: the provider answers a single prompt, with no history and with
/// tools and web off (claude.rs `complete`, the CLI's no-web flags, or a body
/// with no tools at all).
pub async fn memory_once(
    settings: &Settings,
    system: &str,
    prompt: &str,
) -> Result<String, String> {
    let provider = settings.chat_provider.as_str();
    let model = model_for(settings, provider);
    if cli_relay::uses_subscription(settings, provider) {
        return cli_relay::send_once(provider, &model, system, prompt).await;
    }
    if provider.is_empty() || provider == ANTHROPIC {
        return claude::complete(&model, system, prompt, 1024, std::time::Duration::from_secs(90)).await;
    }
    if let Some(p) = openai_compat::provider(provider) {
        return openai_compat::send_once(p, &model, system, prompt).await;
    }
    if let Some(server) = local_chat::server(settings, provider) {
        return local_chat::ask_once(&server, &model, system, prompt).await;
    }
    Err(format!("Unknown chat provider: {provider}"))
}

/// The models `provider` offers. Asked only when the user opens the picker on
/// that provider, and only once it has a key (or, for a local server, an
/// address): nothing is sent anywhere before that.
pub async fn models(settings: &Settings, provider: &str) -> Result<Vec<ModelInfo>, String> {
    let no_key = || crate::i18n::t("No API key — add it in Settings.");
    if cli_relay::uses_subscription(settings, provider) {
        return Ok(cli_relay::models(provider));
    }
    if provider == ANTHROPIC {
        return claude::available_models().await;
    }
    if let Some(p) = openai_compat::provider(provider) {
        let key = secrets::get(p.key).ok_or_else(no_key)?;
        return openai_compat::models(p, &key).await;
    }
    if let Some(server) = local_chat::server(settings, provider) {
        return local_chat::models(&server).await;
    }
    Err(format!("Unknown chat provider: {provider}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_comes_from_the_settings_or_the_provider_default() {
        let mut s = Settings::default();
        assert_eq!(model_for(&s, "anthropic"), claude::DEFAULT_MODEL);
        assert_eq!(model_for(&s, "openai"), openai_compat::provider("openai").unwrap().default_model);
        assert_eq!(model_for(&s, "ollama"), "");
        s.chat_models.insert("openai".into(), " gpt-x ".into());
        s.chat_models.insert("ollama".into(), "llama3.2".into());
        s.model = "claude-haiku-4-5".into();
        assert_eq!(model_for(&s, "openai"), "gpt-x");
        assert_eq!(model_for(&s, "ollama"), "llama3.2");
        assert_eq!(model_for(&s, "anthropic"), "claude-haiku-4-5");
    }
}
