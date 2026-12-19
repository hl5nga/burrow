//! AI command suggestions (T35): one request to Claude or Gemini with the
//! prompt the frontend built. The API keys live in the macOS Keychain and are
//! only ever read here; the webview can store, clear and ask whether one
//! exists, but never read one back. Calls are made from Rust so the key never
//! touches page code.

use std::time::Duration;

use serde_json::{json, Value};

const TIMEOUT: Duration = Duration::from_secs(45);
/// What one request may carry (the frontend trims the screen long before this).
const MAX_PROMPT_BYTES: usize = 64 * 1024;
const MAX_OUTPUT_TOKENS: u32 = 1024;

const DEFAULT_CLAUDE_MODEL: &str = "claude-haiku-5-5";
const DEFAULT_GEMINI_MODEL: &str = "gemini-flash-latest";

#[derive(Clone, Copy, PartialEq, Debug)]
enum Provider {
    Claude,
    Gemini,
}

impl Provider {
    fn parse(name: &str) -> Result<Self, String> {
        match name {
            "claude" => Ok(Self::Claude),
            "gemini" => Ok(Self::Gemini),
            _ => Err(format!("알 수 없는 AI 제공자: {name}")),
        }
    }

    /// Keychain account for this provider's key (service "Burrow SSH", see secret.rs).
    fn account(self) -> &'static str {
        match self {
            Self::Claude => "ai:claude",
            Self::Gemini => "ai:gemini",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Gemini => "Gemini",
        }
    }
}

/// The model goes into a URL path (Gemini), so only plain model-name characters pass.
fn valid_model(model: &str) -> bool {
    (1..=80).contains(&model.len())
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
}

fn valid_key(key: &str) -> bool {
    (8..=512).contains(&key.len()) && key.chars().all(|c| c.is_ascii_graphic())
}

#[tauri::command(async)]
pub fn ai_key_saved(provider: String) -> Result<bool, String> {
    Ok(crate::secret::get(Provider::parse(&provider)?.account()).is_some())
}

#[tauri::command(async)]
pub fn ai_key_set(provider: String, key: String) -> Result<(), String> {
    let provider = Provider::parse(&provider)?;
    let key = key.trim();
    if !valid_key(key) {
        return Err("API 키 형식이 올바르지 않습니다".into());
    }
    crate::secret::set(provider.account(), key)
}

#[tauri::command(async)]
pub fn ai_key_clear(provider: String) -> Result<(), String> {
    crate::secret::delete(Provider::parse(&provider)?.account());
    Ok(())
}

// ---------- request / response shapes ----------

fn claude_body(model: &str, system: &str, user: &str) -> Value {
    json!({
        "model": model,
        "max_tokens": MAX_OUTPUT_TOKENS,
        "system": system,
        "messages": [{ "role": "user", "content": user }],
    })
}

fn gemini_body(system: &str, user: &str) -> Value {
    json!({
        "systemInstruction": { "parts": [{ "text": system }] },
        "contents": [{ "role": "user", "parts": [{ "text": user }] }],
        "generationConfig": {
            "responseMimeType": "application/json",
            "maxOutputTokens": MAX_OUTPUT_TOKENS,
            "temperature": 0.2,
        },
    })
}

/// The reply text of a Claude Messages response (its text blocks, in order).
fn claude_text(reply: &Value) -> Option<String> {
    let text: String = reply
        .get("content")?
        .as_array()?
        .iter()
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect();
    (!text.is_empty()).then_some(text)
}

fn gemini_text(reply: &Value) -> Option<String> {
    let text: String = reply
        .get("candidates")?
        .get(0)?
        .get("content")?
        .get("parts")?
        .as_array()?
        .iter()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .collect();
    (!text.is_empty()).then_some(text)
}

/// The provider's own error message, when the body is its usual error JSON.
fn api_error(body: &Value) -> Option<String> {
    let error = body.get("error")?;
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())?;
    Some(message.chars().take(300).collect())
}

fn status_hint(status: u16) -> &'static str {
    match status {
        400 => "요청이 거절되었습니다 (모델 이름을 확인하세요)",
        401 | 403 => "API 키가 올바르지 않거나 권한이 없습니다",
        404 => "모델을 찾을 수 없습니다 (모델 이름을 확인하세요)",
        429 => "요청이 너무 많거나 한도를 넘었습니다",
        500..=599 => "AI 서버에 문제가 있습니다. 잠시 뒤 다시 시도하세요",
        _ => "요청에 실패했습니다",
    }
}

/// Sends one prompt and returns the model's reply text. `model` "" = the provider's default.
#[tauri::command(async)]
pub fn ai_complete(
    provider: String,
    model: String,
    system: String,
    user: String,
) -> Result<String, String> {
    let provider = Provider::parse(&provider)?;
    let model = match model.trim() {
        "" => match provider {
            Provider::Claude => DEFAULT_CLAUDE_MODEL,
            Provider::Gemini => DEFAULT_GEMINI_MODEL,
        }
        .to_string(),
        m if valid_model(m) => m.to_string(),
        _ => return Err("모델 이름에 쓸 수 없는 문자가 있습니다".into()),
    };
    if system.len() + user.len() > MAX_PROMPT_BYTES {
        return Err("보낼 내용이 너무 깁니다".into());
    }
    let key = crate::secret::get(provider.account())
        .ok_or_else(|| format!("{} API 키가 저장되어 있지 않습니다", provider.label()))?;

    let client = reqwest::blocking::Client::builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let request = match provider {
        Provider::Claude => client
            .post("https://api.anthropic.com/v1/messages")
            .header("x-api-key", &key)
            .header("anthropic-version", "2023-06-01")
            .json(&claude_body(&model, &system, &user)),
        Provider::Gemini => client
            .post(format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            ))
            .header("x-goog-api-key", &key)
            .json(&gemini_body(&system, &user)),
    };
    let response = request.send().map_err(|e| {
        if e.is_timeout() {
            "AI 응답이 너무 오래 걸립니다".to_string()
        } else {
            // The error text can carry the URL but never headers; the key is only in headers.
            format!("AI 서버에 연결하지 못했습니다: {}", e.without_url())
        }
    })?;
    let status = response.status().as_u16();
    let body: Value = response.json().unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let detail = api_error(&body)
            .map(|m| format!(": {m}"))
            .unwrap_or_default();
        return Err(format!("{}{detail}", status_hint(status)));
    }
    match provider {
        Provider::Claude => claude_text(&body),
        Provider::Gemini => gemini_text(&body),
    }
    .ok_or_else(|| "AI가 빈 응답을 보냈습니다".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_names_are_plain() {
        assert!(valid_model("claude-haiku-5-5"));
        assert!(valid_model("gemini-flash-latest"));
        assert!(valid_model("gemini-2.5-flash"));
        assert!(!valid_model(""));
        assert!(!valid_model("a/b"));
        assert!(!valid_model("x?key=1"));
        assert!(!valid_model("a b"));
    }

    #[test]
    fn keys_must_be_one_token() {
        assert!(valid_key("sk-ant-api03-abcdefgh"));
        assert!(!valid_key("short"));
        assert!(!valid_key("has space in it"));
        assert!(!valid_key("line\nbreak12345"));
    }

    #[test]
    fn reply_text_is_pulled_from_each_provider_shape() {
        let claude =
            json!({"content":[{"type":"text","text":"{\"a\":"},{"type":"text","text":"1}"}]});
        assert_eq!(claude_text(&claude).as_deref(), Some("{\"a\":1}"));
        let gemini = json!({"candidates":[{"content":{"parts":[{"text":"hi"}]}}]});
        assert_eq!(gemini_text(&gemini).as_deref(), Some("hi"));
        assert_eq!(claude_text(&json!({"content":[]})), None);
        assert_eq!(gemini_text(&json!({"candidates":[]})), None);
    }

    #[test]
    fn provider_errors_show_their_message_only() {
        let body = json!({"error":{"type":"x","message":"invalid x-api-key"}});
        assert_eq!(api_error(&body).as_deref(), Some("invalid x-api-key"));
        assert_eq!(api_error(&Value::Null), None);
        assert!(status_hint(401).contains("API 키"));
    }

    #[test]
    fn providers_parse_and_have_separate_keychain_accounts() {
        assert_eq!(Provider::parse("claude").unwrap(), Provider::Claude);
        assert!(Provider::parse("openai").is_err());
        assert_ne!(Provider::Claude.account(), Provider::Gemini.account());
    }
}
