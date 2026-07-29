use tauri::Manager;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::fs;
use std::fs::OpenOptions;
use std::io::Write;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

mod pty;
use pty::PtySessionManager;

use std::sync::Mutex;

/// Active project root for FS/shell sandbox (set from frontend on folder open).
struct ActiveProjectRoot(Mutex<Option<PathBuf>>);

#[derive(Clone)]
struct BenchmarkSessionSnapshot {
    request_path: PathBuf,
    request_text: String,
}

struct BenchmarkSessionState(Mutex<Option<BenchmarkSessionSnapshot>>);

/// Strip Windows extended/verbatim prefixes (`\\?\C:\...`, `\\?\UNC\...`) so
/// canonicalized existing paths and non-canonicalized new-file paths compare equal.
fn strip_extended_path_prefix(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        if let Some(unc) = rest.strip_prefix("UNC\\") {
            return PathBuf::from(format!(r"\\{}", unc));
        }
        return PathBuf::from(rest);
    }
    if let Some(rest) = s.strip_prefix("//?/") {
        if let Some(unc) = rest.strip_prefix("UNC/") {
            return PathBuf::from(format!("//{unc}"));
        }
        return PathBuf::from(rest);
    }
    path
}

fn normalize_path_for_compare(p: &Path) -> PathBuf {
    // Prefer canonicalize when the full path exists, then strip \\?\ so it
    // matches paths that could not be canonicalized (brand-new files).
    if let Ok(c) = fs::canonicalize(p) {
        return strip_extended_path_prefix(c);
    }

    // Walk up to the longest existing ancestor, canonicalize that, then
    // re-append the missing tail. This keeps new-file writes inside the
    // same compare-space as the project root (which itself was canonicalized
    // on Open Folder).
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = p.to_path_buf();
    loop {
        if let Ok(c) = fs::canonicalize(&cursor) {
            let mut out = strip_extended_path_prefix(c);
            for part in missing.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match cursor.file_name() {
            Some(name) => {
                missing.push(name.to_os_string());
                if !cursor.pop() {
                    break;
                }
            }
            None => break,
        }
    }

    // Last resort: clean "." / ".." manually (path may not exist at all yet)
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    strip_extended_path_prefix(out)
}

fn assert_within_project_root(path: &str, root: &Path) -> Result<PathBuf, String> {
    let target = normalize_path_for_compare(Path::new(path));
    let root_n = normalize_path_for_compare(root);
    let root_s = root_n.to_string_lossy().to_lowercase().replace('\\', "/");
    let target_s = target.to_string_lossy().to_lowercase().replace('\\', "/");
    if target_s == root_s {
        return Ok(target);
    }
    let root_prefix = if root_s.ends_with('/') {
        root_s.clone()
    } else {
        format!("{}/", root_s)
    };
    if !target_s.starts_with(&root_prefix) {
        return Err(format!(
            "보안 오류: 프로젝트 루트({})를 벗어난 경로입니다: {} (정규화: {})",
            root.display(),
            path,
            target.display()
        ));
    }
    Ok(target)
}

fn require_project_root(state: &tauri::State<'_, ActiveProjectRoot>) -> Result<PathBuf, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    guard
        .clone()
        .ok_or_else(|| "프로젝트 폴더가 열려있지 않습니다. 먼저 Open Folder를 하세요.".to_string())
}

fn is_dangerous_shell_command(command: &str) -> bool {
    let lower = command.to_lowercase();
    let patterns = [
        "format ",
        "rm -rf /",
        "del /s /q c:",
        "remove-item -recurse",
        "invoke-webrequest",
        "invoke-expression",
        "iex(",
        "iex ",
        "downloadstring",
        "start-process",
        "reg delete",
        "shutdown",
        "mkfs",
        "dd if=",
        ":(){",
        "curl ",
        "wget ",
        "encodedcommand",
    ];
    patterns.iter().any(|p| lower.contains(p))
}

fn ip_is_blocked(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            // Allow full loopback 127.0.0.0/8
            if o[0] == 127 {
                return false;
            }
            o[0] == 10
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
                || (o[0] == 169 && o[1] == 254)
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
        }
        std::net::IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return false;
            }
            // Unique local / link-local
            let segments = v6.segments();
            (segments[0] & 0xfe00) == 0xfc00 || (segments[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Block SSRF to cloud metadata / non-loopback private networks.
/// Uses proper URL parsing (rejects userinfo tricks like http://x@169.254.169.254/).
fn assert_safe_base_url(base_url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(base_url.trim())
        .map_err(|e| format!("잘못된 base_url: {}", e))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("base_url은 http:// 또는 https:// 만 허용됩니다.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("보안 오류: base_url에 userinfo(user@host)는 허용되지 않습니다.".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "base_url에 호스트가 없습니다.".to_string())?
        .to_lowercase();
    if host == "localhost" {
        return Ok(());
    }
    let blocked_hosts = [
        "169.254.169.254",
        "metadata.google.internal",
        "metadata",
        "0.0.0.0",
    ];
    if blocked_hosts.iter().any(|b| host == *b) {
        return Err(format!("보안 오류: 차단된 호스트입니다 ({})", host));
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if ip_is_blocked(ip) {
            return Err(format!(
                "보안 오류: 사설/링크로컬 IP로의 프록시는 차단됩니다 ({})",
                host
            ));
        }
        return Ok(());
    }
    // Hostname: resolve and re-check IPs (prevents DNS rebinding to private ranges)
    match std::net::ToSocketAddrs::to_socket_addrs(&(host.as_str(), parsed.port_or_known_default().unwrap_or(80)))
    {
        Ok(addrs) => {
            for addr in addrs {
                if ip_is_blocked(addr.ip()) {
                    return Err(format!(
                        "보안 오류: 호스트({})가 사설/링크로컬 IP로 해석됩니다",
                        host
                    ));
                }
            }
            Ok(())
        }
        Err(_) => {
            // Unresolvable public hostnames (e.g. offline) — allow; connect will fail later
            Ok(())
        }
    }
}

/// Turn a raw HTTP error body into a short, human-readable summary instead of
/// dumping the entire payload (which can be a multi-KB HTML error page from a
/// proxy/tunnel like ngrok, or a huge JSON blob) straight into the chat UI.
fn summarize_error_body(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return "(응답 본문 없음)".to_string();
    }

    let looks_like_html = {
        let lower = trimmed.to_ascii_lowercase();
        lower.starts_with("<!doctype") || lower.starts_with("<html") || trimmed.starts_with('<')
    };
    if looks_like_html {
        return "서버가 HTML 오류 페이지를 반환했습니다. 주소나 터널(ngrok 등) 연결을 확인하세요.".to_string();
    }

    // Prefer a concise message from common JSON error shapes.
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
        for pointer in [
            "/detail/message",
            "/error/message",
            "/message",
            "/error",
            "/detail",
        ] {
            if let Some(v) = json.pointer(pointer) {
                let s = match v {
                    serde_json::Value::String(s) => s.clone(),
                    serde_json::Value::Null => String::new(),
                    other => other.to_string(),
                };
                let s = s.trim();
                if !s.is_empty() {
                    return truncate_for_display(s);
                }
            }
        }
    }

    truncate_for_display(trimmed)
}

fn truncate_for_display(s: &str) -> String {
    const MAX_CHARS: usize = 220;
    let char_count = s.chars().count();
    if char_count <= MAX_CHARS {
        return s.to_string();
    }
    let mut truncated: String = s.chars().take(MAX_CHARS).collect();
    truncated.push('…');
    truncated
}

fn genesis_projects_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let desktop = app
        .path()
        .desktop_dir()
        .map_err(|e| e.to_string())?;
    Ok(desktop.join("Genesis_Projects"))
}

fn is_sensitive_path(path: &Path) -> bool {
    let s = path.to_string_lossy().replace('\\', "/").to_lowercase();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name == ".env"
        || name.starts_with(".env.")
        || name.ends_with(".pem")
        || name.ends_with(".p12")
        || name.ends_with(".pfx")
        || name == "id_rsa"
        || name == "id_ed25519"
        || name == "credentials.json"
    {
        return true;
    }
    if s.contains("/.git/") || s.contains("/secrets.") || s.contains("/secret.") {
        return true;
    }
    false
}

#[tauri::command]
fn set_active_project_root(
    root: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<(), String> {
    let path = PathBuf::from(&root);
    if !path.exists() || !path.is_dir() {
        return Err(format!("유효한 프로젝트 폴더가 아닙니다: {}", root));
    }
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = Some(normalize_path_for_compare(&path));
    Ok(())
}

#[tauri::command]
fn clear_active_project_root(
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = None;
    Ok(())
}

#[allow(dead_code)]
const OLLAMA_BASE: &str = "http://localhost:11434";

// ─── LLM 공급자 타입 정의 ────────────────────────────────────────────────────
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ProviderType {
    Genesis,
    Openai,
    Anthropic,
    Gemini,
    Custom,
    /// NVIDIA NIM (build.nvidia.com / integrate.api.nvidia.com) — OpenAI 호환
    Nvidia,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ProviderConfig {
    pub provider_type: ProviderType,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
}

// ─── 공급자별 채팅 응답 파싱 구조체 ──────────────────────────────────────────
#[derive(Deserialize)]
struct OpenAIChatResponse {
    choices: Option<Vec<OpenAIChoice>>,
    error: Option<OpenAIError>,
}

#[derive(Deserialize)]
struct OpenAIChoice {
    message: Option<OpenAIMessage>,
}

#[derive(Deserialize)]
struct OpenAIMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct OpenAIError {
    message: String,
}

#[derive(Deserialize)]
struct AnthropicResponse {
    content: Option<Vec<AnthropicContent>>,
    error: Option<AnthropicError>,
}

#[derive(Deserialize)]
struct AnthropicContent {
    #[serde(rename = "type")]
    content_type: String,
    text: Option<String>,
}

#[derive(Deserialize)]
struct AnthropicError {
    message: String,
}

#[derive(Deserialize)]
struct GeminiResponse {
    candidates: Option<Vec<GeminiCandidate>>,
    error: Option<GeminiError>,
}

#[derive(Deserialize)]
struct GeminiCandidate {
    content: Option<GeminiContent>,
}

#[derive(Deserialize)]
struct GeminiContent {
    parts: Option<Vec<GeminiPart>>,
}

#[derive(Deserialize)]
struct GeminiPart {
    text: Option<String>,
}

#[derive(Deserialize)]
struct GeminiError {
    message: String,
}

// ─── 공급자 연결 테스트 결과 구조체 ──────────────────────────────────────────
#[derive(Serialize)]
pub struct ConnectionTestResult {
    pub success: bool,
    pub latency_ms: Option<u64>,
    pub error: Option<String>,
    pub models: Vec<String>,
    pub loaded_models: Vec<String>,
    pub warning: Option<String>,
}

fn conn_fail(error: String, latency_ms: Option<u64>) -> ConnectionTestResult {
    ConnectionTestResult {
        success: false,
        latency_ms,
        error: Some(error),
        models: vec![],
        loaded_models: vec![],
        warning: None,
    }
}

fn conn_ok(latency_ms: u64, models: Vec<String>) -> ConnectionTestResult {
    ConnectionTestResult {
        success: true,
        latency_ms: Some(latency_ms),
        error: None,
        models,
        loaded_models: vec![],
        warning: None,
    }
}

/// Genesis Engine /health에서 loaded_models를 조회하고 경고 메시지를 생성합니다.
async fn genesis_health_check(
    client: &reqwest::Client,
    base: &str,
    target_model: Option<&str>,
) -> (Vec<String>, Option<String>) {
    let root = base.strip_suffix("/v1").unwrap_or(base).trim_end_matches('/');
    let health_url = format!("{}/health", root);

    let Ok(resp) = client
        .get(&health_url)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
    else {
        return (vec![], None);
    };

    if !resp.status().is_success() {
        return (vec![], None);
    }

    let Ok(health) = resp.json::<serde_json::Value>().await else {
        return (vec![], None);
    };

    let loaded: Vec<String> = health
        .get("loaded_models")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let warning = if let Some(target) = target_model {
        if !target.is_empty() && !loaded.iter().any(|m| m == target) {
            Some(format!(
                "서버 연결됨 — '{}' 모델이 아직 메모리에 로드되지 않았습니다. 첫 채팅 시 자동 로드되거나 Surgery 패널에서 수동 로드하세요.",
                target
            ))
        } else {
            None
        }
    } else if loaded.is_empty() {
        Some(
            "서버 연결됨 — 로드된 모델이 없습니다. 첫 채팅 시 자동 로드되거나 Surgery 패널에서 수동 로드하세요."
                .to_string(),
        )
    } else {
        None
    };

    (loaded, warning)
}

// ─── 범용 LLM 채팅 커맨드 ────────────────────────────────────────────────────
#[tauri::command]
async fn chat_with_provider(
    provider_type: String,
    base_url: String,
    api_key: Option<String>,
    model: String,
    system_prompt: Option<String>,
    user_prompt: String,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
) -> Result<String, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');

    match provider_type.as_str() {
        // ── OpenAI / OpenAI 호환 / Custom / Genesis / NVIDIA NIM ──────────
        "openai" | "custom" | "genesis" | "nvidia" => {
            let mut messages = vec![];
            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    messages.push(serde_json::json!({ "role": "system", "content": sys }));
                }
            }
            messages.push(serde_json::json!({ "role": "user", "content": user_prompt }));

            let is_local = provider_type == "genesis"
                || base.contains("127.0.0.1")
                || base.contains("localhost");
            // 대형 모델(70B+) 감지 — NIM 기본값을 높게 설정
            let lower_model = model.to_lowercase();
            let is_large_model = lower_model.contains("70b") || lower_model.contains("72b")
                || lower_model.contains("405b") || lower_model.contains("dracarys")
                || lower_model.contains("llama-3") || lower_model.contains("mixtral")
                || lower_model.contains("mistral-large");
            let default_max = if is_local {
                16384
            } else if is_large_model {
                16384  // 70B 모델 기본값 대폭 증가
            } else {
                8192
            };
            let effective_max = max_tokens.unwrap_or(default_max);
            let effective_temp = temperature.unwrap_or(0.7);
            // NVIDIA NIM 권장 top_p=0.7, 기타 프로바이더는 None
            let effective_top_p = top_p.unwrap_or_else(|| {
                if provider_type == "nvidia" { 0.7 } else { 1.0 }
            });

            let mut body_map = serde_json::json!({
                "model": model,
                "messages": messages,
                "stream": false,
                "max_tokens": effective_max,
                "temperature": effective_temp,
                "top_p": effective_top_p
            });

            // NVIDIA NIM 전용 파라미터
            if provider_type == "nvidia" {
                body_map["frequency_penalty"] = serde_json::json!(0.0);
                body_map["presence_penalty"] = serde_json::json!(0.0);
            }

            let key = api_key.unwrap_or_default();
            let response = client
                .post(format!("{}/chat/completions", base))
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", key))
                .json(&body_map)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status_code = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                // OpenAI 형식 및 Genesis 형식 에러 파싱
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    // Genesis detail.message (503)
                    if let Some(msg) = err_json.pointer("/detail/message").and_then(|v| v.as_str()) {
                        let hint = err_json.pointer("/detail/hint")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if hint.is_empty() {
                            return Err(msg.to_string());
                        } else {
                            return Err(format!("{}\n{}", msg, hint));
                        }
                    }
                    // OpenAI 형식 에러
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                    // FastAPI detail string
                    if let Some(detail) = err_json.get("detail").and_then(|v| v.as_str()) {
                        return Err(detail.to_string());
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status_code, summarize_error_body(&body_text)));
            }

            let data: OpenAIChatResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.choices
                .and_then(|c| c.into_iter().next())
                .and_then(|c| c.message)
                .and_then(|m| m.content)
                .unwrap_or_default();

            Ok(strip_think_tags(&content))
        }

        // ── Anthropic Claude ──────────────────────────────────────────────
        "anthropic" => {
            let key = api_key.unwrap_or_default();
            let mut body = serde_json::json!({
                "model": model,
                "max_tokens": 8192,
                "messages": [{ "role": "user", "content": user_prompt }]
            });

            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    body["system"] = serde_json::json!(sys);
                }
            }

            let response = client
                .post(format!("{}/messages", base))
                .header("Content-Type", "application/json")
                .header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status, summarize_error_body(&body_text)));
            }

            let data: AnthropicResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.content
                .and_then(|c| c.into_iter().find(|b| b.content_type == "text"))
                .and_then(|b| b.text)
                .unwrap_or_default();

            Ok(content)
        }

        // ── Google Gemini ─────────────────────────────────────────────────
        "gemini" => {
            let key = api_key.unwrap_or_default();
            let mut contents = vec![];

            // Gemini는 system_instruction을 별도 필드로 처리
            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    // user turn으로 prepend (Gemini 1.5는 system_instruction 지원)
                    contents.push(serde_json::json!({
                        "role": "user",
                        "parts": [{ "text": sys }]
                    }));
                    contents.push(serde_json::json!({
                        "role": "model",
                        "parts": [{ "text": "Understood. I will follow these instructions." }]
                    }));
                }
            }
            contents.push(serde_json::json!({
                "role": "user",
                "parts": [{ "text": user_prompt }]
            }));

            let body = serde_json::json!({
                "contents": contents,
                "generationConfig": {
                    "maxOutputTokens": 8192
                }
            });

            let url = format!("{}/models/{}:generateContent?key={}", base, model, key);
            let response = client
                .post(&url)
                .header("Content-Type", "application/json")
                .json(&body)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status, summarize_error_body(&body_text)));
            }

            let data: GeminiResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.candidates
                .and_then(|c| c.into_iter().next())
                .and_then(|c| c.content)
                .and_then(|c| c.parts)
                .and_then(|p| p.into_iter().next())
                .and_then(|p| p.text)
                .unwrap_or_default();

            Ok(content)
        }

        _ => Err(format!("지원하지 않는 공급자 타입: {}", provider_type)),
    }
}

// ─── 범용 LLM 채팅 히스토리 포함 커맨드 ───────────────────────────────────────────
#[tauri::command]
async fn chat_with_history(
    provider_type: String,
    base_url: String,
    api_key: Option<String>,
    model: String,
    system_prompt: Option<String>,
    messages: Vec<OllamaMessage>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
) -> Result<String, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');

    match provider_type.as_str() {
        // ── OpenAI / OpenAI 호환 / Custom / Genesis / NVIDIA NIM ──────────
        "openai" | "custom" | "genesis" | "nvidia" => {
            let mut api_messages = vec![];
            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    api_messages.push(serde_json::json!({ "role": "system", "content": sys }));
                }
            }
            for msg in messages {
                api_messages.push(serde_json::json!({ "role": msg.role, "content": msg.content }));
            }

            let is_local = provider_type == "genesis"
                || base.contains("127.0.0.1")
                || base.contains("localhost");
            let lower_model = model.to_lowercase();
            let is_large_model = lower_model.contains("70b") || lower_model.contains("72b")
                || lower_model.contains("405b") || lower_model.contains("dracarys")
                || lower_model.contains("llama-3") || lower_model.contains("mixtral")
                || lower_model.contains("mistral-large");
            let default_max = if is_local {
                16384
            } else if is_large_model {
                16384
            } else {
                8192
            };
            let effective_max = max_tokens.unwrap_or(default_max);
            let effective_temp = temperature.unwrap_or(0.7);
            let effective_top_p = top_p.unwrap_or_else(|| {
                if provider_type == "nvidia" { 0.7 } else { 1.0 }
            });

            let mut body = serde_json::json!({
                "model": model,
                "messages": api_messages,
                "stream": false,
                "max_tokens": effective_max,
                "temperature": effective_temp,
                "top_p": effective_top_p
            });

            if provider_type == "nvidia" {
                body["frequency_penalty"] = serde_json::json!(0.0);
                body["presence_penalty"] = serde_json::json!(0.0);
            }

            let key = api_key.unwrap_or_default();
            let response = client
                .post(format!("{}/chat/completions", base))
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", key))
                .json(&body)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status_code = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    if let Some(msg) = err_json.pointer("/detail/message").and_then(|v| v.as_str()) {
                        let hint = err_json.pointer("/detail/hint")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if hint.is_empty() {
                            return Err(msg.to_string());
                        } else {
                            return Err(format!("{}\n{}", msg, hint));
                        }
                    }
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                    if let Some(detail) = err_json.get("detail").and_then(|v| v.as_str()) {
                        return Err(detail.to_string());
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status_code, summarize_error_body(&body_text)));
            }

            let data: OpenAIChatResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.choices
                .and_then(|c| c.into_iter().next())
                .and_then(|c| c.message)
                .and_then(|m| m.content)
                .unwrap_or_default();

            Ok(strip_think_tags(&content))
        }

        // ── Anthropic Claude ──────────────────────────────────────────────
        "anthropic" => {
            let key = api_key.unwrap_or_default();
            let mut api_messages = vec![];
            for msg in messages {
                api_messages.push(serde_json::json!({ "role": msg.role, "content": msg.content }));
            }

            let mut body = serde_json::json!({
                "model": model,
                "max_tokens": 8192,
                "messages": api_messages
            });

            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    body["system"] = serde_json::json!(sys);
                }
            }

            let response = client
                .post(format!("{}/messages", base))
                .header("Content-Type", "application/json")
                .header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status, summarize_error_body(&body_text)));
            }

            let data: AnthropicResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.content
                .and_then(|c| c.into_iter().find(|b| b.content_type == "text"))
                .and_then(|b| b.text)
                .unwrap_or_default();

            Ok(content)
        }

        // ── Google Gemini ─────────────────────────────────────────────────
        "gemini" => {
            let key = api_key.unwrap_or_default();
            let mut contents = vec![];

            if let Some(sys) = system_prompt {
                if !sys.is_empty() {
                    contents.push(serde_json::json!({
                        "role": "user",
                        "parts": [{ "text": sys }]
                    }));
                    contents.push(serde_json::json!({
                        "role": "model",
                        "parts": [{ "text": "Understood. I will follow these instructions." }]
                    }));
                }
            }

            for msg in messages {
                let role = if msg.role == "assistant" { "model" } else { "user" };
                contents.push(serde_json::json!({
                    "role": role,
                    "parts": [{ "text": msg.content }]
                }));
            }

            let body = serde_json::json!({
                "contents": contents,
                "generationConfig": {
                    "maxOutputTokens": 8192
                }
            });

            let url = format!("{}/models/{}:generateContent?key={}", base, model, key);
            let response = client
                .post(&url)
                .header("Content-Type", "application/json")
                .json(&body)
                .timeout(std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS))
                .send()
                .await
                .map_err(|e| format!("연결 실패: {}", e))?;

            if !response.status().is_success() {
                let status = response.status().as_u16();
                let body_text = response.text().await.unwrap_or_default();
                if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    if let Some(msg) = err_json.pointer("/error/message").and_then(|v| v.as_str()) {
                        return Err(format!("API 오류: {}", msg));
                    }
                }
                return Err(format!("서버 오류 HTTP {}: {}", status, summarize_error_body(&body_text)));
            }

            let data: GeminiResponse = response
                .json()
                .await
                .map_err(|e| format!("응답 파싱 실패: {}", e))?;

            if let Some(err) = data.error {
                return Err(format!("API 오류: {}", err.message));
            }

            let content = data.candidates
                .and_then(|c| c.into_iter().next())
                .and_then(|c| c.content)
                .and_then(|c| c.parts)
                .and_then(|p| p.into_iter().next())
                .and_then(|p| p.text)
                .unwrap_or_default();

            Ok(content)
        }

        _ => Err(format!("지원하지 않는 공급자 타입: {}", provider_type)),
    }
}

// ─── 공급자 연결 테스트 ────────────────────────────────────────────────────────
#[tauri::command]
async fn test_provider_connection(
    provider_type: String,
    base_url: String,
    api_key: Option<String>,
    model: Option<String>,
) -> ConnectionTestResult {
    if let Err(e) = assert_safe_base_url(&base_url) {
        return conn_fail(e, None);
    }
    let client = match http_client() {
        Ok(c) => c,
        Err(e) => return conn_fail(e, None),
    };

    let base = base_url.trim_end_matches('/');
    let start = std::time::Instant::now();

    match provider_type.as_str() {
        "openai" | "custom" | "genesis" | "nvidia" => {
            let key = api_key.unwrap_or_default();
            match client
                .get(format!("{}/models", base))
                .header("Authorization", format!("Bearer {}", key))
                .timeout(std::time::Duration::from_secs(8))
                .send().await
            {
                Err(e) => conn_fail(format!("연결 실패: {}", e), None),
                Ok(resp) => {
                    let latency = start.elapsed().as_millis() as u64;
                    if !resp.status().is_success() {
                        let body = resp.text().await.unwrap_or_default();
                        let msg = serde_json::from_str::<serde_json::Value>(&body)
                            .ok()
                            .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                            .unwrap_or_else(|| summarize_error_body(&body));
                        return conn_fail(msg, Some(latency));
                    }
                    let models = resp.json::<serde_json::Value>().await
                        .ok()
                        .and_then(|v| v.get("data").and_then(|d| d.as_array()).cloned())
                        .map(|arr| arr.iter().filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(|s| s.to_string())).collect())
                        .unwrap_or_default();

                    if provider_type == "genesis" {
                        let (loaded_models, warning) = genesis_health_check(
                            &client,
                            base,
                            model.as_deref(),
                        ).await;
                        return ConnectionTestResult {
                            success: true,
                            latency_ms: Some(latency),
                            error: None,
                            models,
                            loaded_models,
                            warning,
                        };
                    }

                    // NVIDIA NIM: /models 가 목록을 반환 못하면 기본 모델 목록 제공
                    if provider_type == "nvidia" && models.is_empty() {
                        return conn_ok(latency, vec![
                            "abacusai/dracarys-llama-3.1-70b-instruct".to_string(),
                            "meta/llama-3.1-70b-instruct".to_string(),
                            "meta/llama-3.1-405b-instruct".to_string(),
                            "mistralai/mixtral-8x7b-instruct-v0.1".to_string(),
                        ]);
                    }

                    conn_ok(latency, models)
                }
            }
        }
        "anthropic" => {
            // Anthropic은 공개 테스트 엔드포인트가 없으므로 소형 completion으로 확인
            let key = api_key.unwrap_or_default();
            let body = serde_json::json!({
                "model": "claude-3-haiku-20240307",
                "max_tokens": 1,
                "messages": [{ "role": "user", "content": "hi" }]
            });
            match client
                .post(format!("{}/messages", base))
                .header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .timeout(std::time::Duration::from_secs(12))
                .send().await
            {
                Err(e) => conn_fail(format!("연결 실패: {}", e), None),
                Ok(resp) => {
                    let latency = start.elapsed().as_millis() as u64;
                    let status = resp.status();
                    if status.is_success() {
                        conn_ok(latency, vec![
                            "claude-opus-4-5".to_string(),
                            "claude-sonnet-4-5".to_string(),
                            "claude-haiku-4-5".to_string(),
                            "claude-3-5-sonnet-20241022".to_string(),
                            "claude-3-opus-20240229".to_string(),
                        ])
                    } else {
                        let body_text = resp.text().await.unwrap_or_default();
                        let msg = serde_json::from_str::<serde_json::Value>(&body_text)
                            .ok()
                            .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                            .unwrap_or_else(|| format!("HTTP {}", status));
                        conn_fail(msg, Some(latency))
                    }
                }
            }
        }
        "gemini" => {
            let key = api_key.unwrap_or_default();
            let url = format!("{}/models?key={}", base, key);
            match client.get(&url).timeout(std::time::Duration::from_secs(8)).send().await {
                Err(e) => conn_fail(format!("연결 실패: {}", e), None),
                Ok(resp) => {
                    let latency = start.elapsed().as_millis() as u64;
                    if !resp.status().is_success() {
                        let body = resp.text().await.unwrap_or_default();
                        let msg = serde_json::from_str::<serde_json::Value>(&body)
                            .ok()
                            .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                            .unwrap_or_else(|| summarize_error_body(&body));
                        return conn_fail(msg, Some(latency));
                    }
                    let models = resp.json::<serde_json::Value>().await
                        .ok()
                        .and_then(|v| v.get("models").and_then(|m| m.as_array()).cloned())
                        .map(|arr| arr.iter().filter_map(|m| {
                            m.get("name").and_then(|n| n.as_str())
                                .map(|s| s.trim_start_matches("models/").to_string())
                        }).collect())
                        .unwrap_or_default();
                    conn_ok(latency, models)
                }
            }
        }
        _ => conn_fail(format!("지원하지 않는 공급자: {}", provider_type), None),
    }
}

// ─── 공통 HTTP 클라이언트 ──────────────────────────────────────────────────────
/// Long agent runs (multi-file SLM) need generous timeouts; ngrok free tunnels
/// also benefit from TCP keep-alive so idle gaps mid-generation do not drop.
fn http_client() -> Result<reqwest::Client, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    // ngrok free browser interstitial bypass
    if let Ok(val) = reqwest::header::HeaderValue::from_str("true") {
        headers.insert("ngrok-skip-browser-warning", val);
    }
    reqwest::Client::builder()
        .default_headers(headers)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(45))
        .tcp_keepalive(std::time::Duration::from_secs(30))
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| format!("HTTP 클라이언트 생성 실패: {}", e))
}

/// Chat / completions: allow long multi-step SLM generations over remote tunnels.
const LLM_REQUEST_TIMEOUT_SECS: u64 = 600;
/// Model download + load can take many minutes on Colab.
const MODEL_LOAD_TIMEOUT_SECS: u64 = 1800;

// ─── Ollama 관련 구조체 정의 ────────────────────────────────────────────────────
#[derive(Serialize, Deserialize, Clone)]
struct OllamaMessage {
    role: String,
    content: String,
}

fn strip_think_tags(text: &str) -> String {
    let mut result = text.to_string();
    loop {
        match (result.find("<think>"), result.find("</think>")) {
            (Some(start), Some(end_offset)) => {
                let end = end_offset + "</think>".len();
                if start < end { result.drain(start..end); } else { break; }
            }
            _ => break,
        }
    }
    result.trim().to_string()
}

// ─── 파일 시스템 노드 구조체 (재귀 검색용) ───────────────────────────────────────
#[derive(Serialize, Deserialize, Clone)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Option<Vec<FileNode>>,
}

// ─── 파일 엔트리 구조체 (단일 레벨용) ───────────────────────────────────────────
#[derive(Serialize, Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

// ─── 신규: 폴더 선택기 (Native Folder Picker) ─────────────────────────────────────
#[tauri::command]
async fn select_directory() -> Result<Option<String>, String> {
    let dialog = rfd::AsyncFileDialog::new()
        .set_title("Open Project Folder")
        .pick_folder()
        .await;
    
    Ok(dialog.map(|d| d.path().to_string_lossy().to_string()))
}

// ─── 신규: 파일 읽기 ───────────────────────────────────────────────────────────
#[tauri::command]
fn read_file(path: String, state: tauri::State<'_, ActiveProjectRoot>) -> Result<String, String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&path, &root)?;
    if is_sensitive_path(&safe) {
        return Err(format!("보안 오류: 민감 파일 경로 접근이 차단되었습니다 ({})", path));
    }
    fs::read_to_string(safe).map_err(|e| format!("파일 읽기 실패: {}", e))
}

#[cfg(target_os = "windows")]
fn replace_file_atomically(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "Kernel32")]
    extern "system" {
        fn ReplaceFileW(
            replaced_file_name: *const u16,
            replacement_file_name: *const u16,
            backup_file_name: *const u16,
            replace_flags: u32,
            exclude: *mut std::ffi::c_void,
            reserved: *mut std::ffi::c_void,
        ) -> i32;
    }

    if !target.exists() {
        return fs::rename(source, target);
    }

    let target_wide: Vec<u16> = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let source_wide: Vec<u16> = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        ReplaceFileW(
            target_wide.as_ptr(),
            source_wide.as_ptr(),
            ptr::null(),
            0x0000_0002,
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
fn replace_file_atomically(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(source, target)
}

fn atomic_write_file(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();

    let mut temp_path = None;
    let mut temp_file = None;
    for attempt in 0..16_u32 {
        let candidate = parent.join(format!(
            ".{file_name}.genesis-{}-{nonce}-{attempt}.tmp",
            std::process::id()
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temp_path = Some(candidate);
                temp_file = Some(file);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }

    let temp_path = temp_path.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "고유 임시 파일을 만들 수 없습니다.",
        )
    })?;
    let mut temp_file = temp_file.expect("temporary file path and handle are created together");

    let result = (|| -> std::io::Result<()> {
        temp_file.write_all(content)?;
        temp_file.sync_all()?;
        if let Ok(metadata) = fs::metadata(path) {
            fs::set_permissions(&temp_path, metadata.permissions())?;
        }
        drop(temp_file);
        replace_file_atomically(&temp_path, path)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

// ─── 신규: 파일 쓰기 ───────────────────────────────────────────────────────────
#[tauri::command]
fn write_file(
    path: String,
    content: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let path_buf = assert_within_project_root(&path, &root)?;
    if let Some(parent) = path_buf.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("폴더 생성 실패: {}", e))?;
        }
    }
    atomic_write_file(&path_buf, content.as_bytes())
        .map_err(|e| format!("파일 쓰기 실패: {}", e))
}

// ─── 신규: 빈 파일 생성 ─────────────────────────────────────────────────────────
#[tauri::command]
fn create_file(path: String, state: tauri::State<'_, ActiveProjectRoot>) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let path_buf = assert_within_project_root(&path, &root)?;
    if let Some(parent) = path_buf.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("폴더 생성 실패: {}", e))?;
        }
    }
    if path_buf.exists() {
        return Err("파일이 이미 존재합니다.".to_string());
    }
    fs::write(path_buf, "").map_err(|e| format!("파일 생성 실패: {}", e))
}

// ─── 신규: 파일/폴더 삭제 ───────────────────────────────────────────────────────
#[tauri::command]
fn delete_file(path: String, state: tauri::State<'_, ActiveProjectRoot>) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let path_buf = assert_within_project_root(&path, &root)?;
    if !path_buf.exists() {
        return Ok(());
    }
    if path_buf.is_dir() {
        fs::remove_dir_all(path_buf).map_err(|e| format!("폴더 삭제 실패: {}", e))
    } else {
        fs::remove_file(path_buf).map_err(|e| format!("파일 삭제 실패: {}", e))
    }
}

// ─── 신규: 이름 변경 (Rename) ──────────────────────────────────────────────────
#[tauri::command]
fn rename_file(
    old_path: String,
    new_path: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let old_buf = assert_within_project_root(&old_path, &root)?;
    let new_buf = assert_within_project_root(&new_path, &root)?;
    fs::rename(old_buf, new_buf).map_err(|e| format!("이름 변경 실패: {}", e))
}

// ─── 신규: 이동 (Move) ─────────────────────────────────────────────────────────
#[tauri::command]
fn move_file(
    old_path: String,
    new_path: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let old_buf = assert_within_project_root(&old_path, &root)?;
    let new_buf = assert_within_project_root(&new_path, &root)?;
    if let Some(parent) = new_buf.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("대상 폴더 생성 실패: {}", e))?;
    }
    fs::rename(old_buf, new_buf).map_err(|e| format!("이동 실패: {}", e))
}

// ─── 신규: 폴더 생성 (mkdir) ────────────────────────────────────────────────────
#[tauri::command]
fn mkdir(path: String, state: tauri::State<'_, ActiveProjectRoot>) -> Result<(), String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&path, &root)?;
    fs::create_dir_all(safe).map_err(|e| format!("폴더 생성 실패: {}", e))
}

// ─── 신규: 단일 레벨 폴더 내용 목록 ────────────────────────────────────────────────
#[tauri::command]
fn list_directory(
    path: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<Vec<FileEntry>, String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&path, &root)?;
    let entries = fs::read_dir(safe).map_err(|e| format!("폴더 열기 실패: {}", e))?;
    let mut file_entries = Vec::new();
    
    for entry in entries.flatten() {
        let path_buf = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = path_buf.is_dir();
        let size = if is_dir { 0 } else { path_buf.metadata().map(|m| m.len()).unwrap_or(0) };
        
        file_entries.push(FileEntry {
            name,
            path: path_buf.to_string_lossy().to_string(),
            is_dir,
            size,
        });
    }
    
    // 폴더 우선, 그 다음 이름 알파벳 순 정렬
    file_entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            b.is_dir.cmp(&a.is_dir)
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });
    
    Ok(file_entries)
}

// ─── 신규: 재귀적 폴더 스캔 (Tree 구조) ──────────────────────────────────────────
#[tauri::command]
fn scan_directory(
    path: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<FileNode, String> {
    // Allow scanning the path being opened: if no root yet, set it from this path when it is a dir
    {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            let p = PathBuf::from(&path);
            if p.is_dir() {
                *guard = Some(normalize_path_for_compare(&p));
            }
        }
    }
    let root = require_project_root(&state)?;
    let root_path = assert_within_project_root(&path, &root)?;
    if !root_path.exists() {
        return Err("경로가 존재하지 않습니다.".to_string());
    }
    
    let root_node = build_file_tree(&root_path)?;
    Ok(root_node)
}

fn build_file_tree(path: &Path) -> Result<FileNode, String> {
    let name = path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string());
    
    let path_str = path.to_string_lossy().to_string();
    let is_dir = path.is_dir();
    
    let mut children = None;
    if is_dir {
        let mut child_nodes = Vec::new();
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                let entry_path = entry.path();
                let entry_name = entry_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                
                // .git, node_modules, dist, target 등 컴파일/대용량 폴더는 스캔에서 제외
                if entry_name == ".git" || entry_name == "node_modules" || entry_name == "dist" || entry_name == "target" {
                    continue;
                }
                
                if let Ok(child_node) = build_file_tree(&entry_path) {
                    child_nodes.push(child_node);
                }
            }
        }
        
        // 정렬
        child_nodes.sort_by(|a, b| {
            if a.is_dir != b.is_dir {
                b.is_dir.cmp(&a.is_dir)
            } else {
                a.name.to_lowercase().cmp(&b.name.to_lowercase())
            }
        });
        
        children = Some(child_nodes);
    }
    
    Ok(FileNode {
        name,
        path: path_str,
        is_dir,
        children,
    })
}

// ─── 신규: 파일 검색 ───────────────────────────────────────────────────────────
#[tauri::command]
fn search_files(
    project_root: String,
    query: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<Vec<String>, String> {
    let root = require_project_root(&state)?;
    let safe_root = assert_within_project_root(&project_root, &root)?;
    let mut results = Vec::new();
    let query_lower = query.to_lowercase();
    
    for entry in WalkDir::new(&safe_root)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            name != ".git" && name != "node_modules" && name != "dist" && name != "target"
        })
        .flatten() 
    {
        if entry.file_type().is_file() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.to_lowercase().contains(&query_lower) {
                results.push(entry.path().to_string_lossy().to_string());
            }
        }
    }
    
    Ok(results)
}

// ─── 신규: Grep 텍스트 검색 ──────────────────────────────────────────────────────
#[derive(Serialize)]
pub struct GrepResult {
    pub file_path: String,
    pub line_number: usize,
    pub content: String,
}

#[tauri::command]
fn grep_search(
    project_root: String,
    query: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<Vec<GrepResult>, String> {
    let root = require_project_root(&state)?;
    let safe_root = assert_within_project_root(&project_root, &root)?;
    let mut results = Vec::new();
    let query_lower = query.to_lowercase();
    
    for entry in WalkDir::new(&safe_root)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            name != ".git" && name != "node_modules" && name != "dist" && name != "target"
        })
        .flatten() 
    {
        if entry.file_type().is_file() {
            let file_path = entry.path();
            if is_sensitive_path(file_path) {
                continue;
            }
            if let Ok(content) = fs::read_to_string(file_path) {
                for (idx, line) in content.lines().enumerate() {
                    if line.to_lowercase().contains(&query_lower) {
                        results.push(GrepResult {
                            file_path: file_path.to_string_lossy().to_string(),
                            line_number: idx + 1,
                            content: line.trim().to_string(),
                        });
                        
                        // 결과가 너무 많으면 성능 저하 방지를 위해 100개에서 자름
                        if results.len() >= 100 {
                            return Ok(results);
                        }
                    }
                }
            }
        }
    }
    
    Ok(results)
}

// ─── 윈도우용 프로그램 절대 경로 확인 (PATH 훼손 대비) ─────────────────────────
fn resolve_program(program: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if program == "powershell.exe" {
            let paths = [
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                r"C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe",
            ];
            for p in &paths {
                if Path::new(p).exists() {
                    return p.to_string();
                }
            }
        } else if program == "cmd.exe" {
            let paths = [
                r"C:\Windows\System32\cmd.exe",
                r"C:\Windows\SysWOW64\cmd.exe",
            ];
            for p in &paths {
                if Path::new(p).exists() {
                    return p.to_string();
                }
            }
        }
    }
    program.to_string()
}

// ─── 윈도우용 프로세스 창 숨김 헬퍼 ────────────────────────────────────────────────
fn create_command(program: &str) -> Command {
    let resolved = resolve_program(program);
    let mut cmd = Command::new(resolved);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

// ─── 실시간 스트리밍 터미널 명령어 실행 ─────────────────────────────────────────
// REMOVED: execute_terminal_command had no project-root jail / danger filter.
// Agent path uses run_command_sync; interactive UI uses PTY.

// ─── 레거시 호환 (agent toolExecutor에서 사용) ────────────────────────────────
#[tauri::command]
async fn run_command_sync(
    command: String,
    cwd: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<String, String> {
    let root = require_project_root(&state)?;
    let safe_cwd = assert_within_project_root(&cwd, &root)?;
    if is_dangerous_shell_command(&command) {
        return Err("보안 오류: 차단된 위험 명령 패턴입니다.".to_string());
    }
    let output = if cfg!(target_os = "windows") {
        let ps_command = format!(
            "$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; {}",
            command
        );
        create_command("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps_command])
            .current_dir(&safe_cwd)
            .output()
    } else {
        create_command("sh")
            .args(["-c", &command])
            .current_dir(&safe_cwd)
            .output()
    };

    match output {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            if out.status.success() {
                Ok(stdout)
            } else {
                Err(format!("exit {}\n{}\n{}", out.status.code().unwrap_or(-1), stderr, stdout))
            }
        }
        Err(e) => Err(format!("명령어 실행 실패: {}", e)),
    }
}

// ─── 신규: Git Status ──────────────────────────────────────────────────────────
#[tauri::command]
async fn git_status(
    project_root: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<String, String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&project_root, &root)?;
    let output = create_command("git")
        .args(["status", "--porcelain"])
        .current_dir(safe)
        .output();
        
    match output {
        Ok(out) => Ok(String::from_utf8_lossy(&out.stdout).to_string()),
        Err(e) => Err(format!("git status 실행 실패: {}", e)),
    }
}

// ─── 신규: Git Diff ────────────────────────────────────────────────────────────
#[tauri::command]
async fn git_diff(
    project_root: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<String, String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&project_root, &root)?;
    let output = create_command("git")
        .args(["diff"])
        .current_dir(safe)
        .output();
        
    match output {
        Ok(out) => Ok(String::from_utf8_lossy(&out.stdout).to_string()),
        Err(e) => Err(format!("git diff 실행 실패: {}", e)),
    }
}

/// Auto-load after download: NF4 + auto offload defaults for SLM agent path.
#[tauri::command]
async fn auto_load_model(base_url: String, model_id: String, api_key: Option<String>) -> Result<String, String> {
    load_engine_model(
        base_url,
        model_id,
        "nf4".to_string(),
        "auto".to_string(),
        api_key,
    )
    .await
}

// ─── Genesis AI Engine Control Commands ───────────────────────────────────────

#[tauri::command]
async fn load_engine_model(
    base_url: String,
    model_id: String,
    precision: String,
    offload: String,
    api_key: Option<String>,
) -> Result<String, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');
    let key = api_key.unwrap_or_default();
    
    let body = serde_json::json!({
        "model_id": model_id,
        "precision": precision,
        "offload": offload,
    });
    
    let mut req = client
        .post(format!("{}/models/load", base))
        .json(&body);
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", key));
    }
    let response = req
        .timeout(std::time::Duration::from_secs(MODEL_LOAD_TIMEOUT_SECS))
        .send()
        .await
        .map_err(|e| format!("Genesis Engine 연결 실패: {}", e))?;
        
    if !response.status().is_success() {
        let err_text = response.text().await.unwrap_or_default();
        if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&err_text) {
            if let Some(detail) = err_json.get("detail").and_then(|v| v.as_str()) {
                return Err(detail.to_string());
            }
            if let Some(msg) = err_json.pointer("/detail/message").and_then(|v| v.as_str()) {
                return Err(msg.to_string());
            }
        }
        return Err(summarize_error_body(&err_text));
    }
    
    Ok("모델 로드 성공".to_string())
}

#[tauri::command]
async fn unload_engine_model(
    base_url: String,
    model_id: String,
    api_key: Option<String>,
) -> Result<String, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');
    let key = api_key.unwrap_or_default();
    
    let mut req = client
        .post(format!("{}/models/unload?model_id={}", base, model_id));
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", key));
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("Genesis Engine 연결 실패: {}", e))?;
        
    if !response.status().is_success() {
        let err_text = response.text().await.unwrap_or_default();
        return Err(format!("모델 언로드 실패: {}", summarize_error_body(&err_text)));
    }
    
    Ok("모델 언로드 성공".to_string())
}

#[tauri::command]
async fn trigger_fine_tuning(
    base_url: String,
    strategy: String,
    model_id: String,
    dataset_path: String,
    output_dir: String,
    epochs: i32,
    batch_size: i32,
    api_key: Option<String>,
) -> Result<String, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');
    let key = api_key.unwrap_or_default();
    
    let body = serde_json::json!({
        "strategy": strategy,
        "model_id": model_id,
        "dataset_path": dataset_path,
        "output_dir": output_dir,
        "num_epochs": epochs,
        "batch_size": batch_size,
    });
    
    let mut req = client
        .post(format!("{}/training/finetune", base))
        .json(&body);
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", key));
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("Genesis Engine 연결 실패: {}", e))?;
        
    if !response.status().is_success() {
        let err_text = response.text().await.unwrap_or_default();
        return Err(format!("파인튜닝 트리거 실패: {}", summarize_error_body(&err_text)));
    }
    
    Ok("파인튜닝 시작됨".to_string())
}

#[tauri::command]
async fn get_training_status(base_url: String, api_key: Option<String>) -> Result<serde_json::Value, String> {
    assert_safe_base_url(&base_url)?;
    let client = http_client()?;
    let base = base_url.trim_end_matches('/');
    let key = api_key.unwrap_or_default();
    
    let mut req = client.get(format!("{}/training/status", base));
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", key));
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("Genesis Engine 연결 실패: {}", e))?;
        
    if !response.status().is_success() {
        let err_text = response.text().await.unwrap_or_default();
        return Err(format!("훈련 상태 조회 실패: {}", summarize_error_body(&err_text)));
    }
    
    let data = response.json::<serde_json::Value>().await
        .map_err(|e| format!("응답 파싱 실패: {}", e))?;
        
    Ok(data)
}

// ─── 구식: 파일 데스크톱 경로 가져오기 (하위 호환성 유지) ───────────────────────────
#[tauri::command]
fn get_desktop_path(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .desktop_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn create_project_dir(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let root = genesis_projects_root(&app)?;
    // Ensure Genesis_Projects exists so jail root is valid
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let safe = assert_within_project_root(&path, &root)?;
    std::fs::create_dir_all(&safe).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_project_file(app: tauri::AppHandle, path: String, content: String) -> Result<(), String> {
    let root = genesis_projects_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let safe = assert_within_project_root(&path, &root)?;
    if let Some(parent) = safe.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    std::fs::write(&safe, content).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_package_scripts(
    project_root: String,
    state: tauri::State<'_, ActiveProjectRoot>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let root = require_project_root(&state)?;
    let safe = assert_within_project_root(&project_root, &root)?;
    let path = safe.join("package.json");
    if !path.exists() {
        return Ok(std::collections::HashMap::new());
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let json: serde_json::Value = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    let mut scripts = std::collections::HashMap::new();
    if let Some(obj) = json.get("scripts").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                scripts.insert(k.clone(), s.to_string());
            }
        }
    }
    Ok(scripts)
}

fn benchmark_request_path() -> Option<PathBuf> {
    let mut arguments = std::env::args();
    while let Some(argument) = arguments.next() {
        if argument == "--genesis-benchmark-request" {
            return arguments
                .next()
                .filter(|value| !value.trim().is_empty())
                .map(PathBuf::from);
        }
        if let Some(value) = argument.strip_prefix("--genesis-benchmark-request=") {
            if !value.trim().is_empty() {
                return Some(PathBuf::from(value));
            }
        }
    }
    None
}

#[tauri::command]
fn read_benchmark_request(
    state: tauri::State<'_, BenchmarkSessionState>,
) -> Result<Option<String>, String> {
    {
        let guard = state.0.lock().map_err(|error| error.to_string())?;
        if let Some(snapshot) = guard.as_ref() {
            return Ok(Some(snapshot.request_text.clone()));
        }
    }
    let Some(path) = benchmark_request_path() else {
        return Ok(None);
    };
    if fs::symlink_metadata(&path)
        .map_err(|error| format!("benchmark request metadata failed: {}", error))?
        .file_type()
        .is_symlink()
    {
        return Err("benchmark request path must not be a symlink".to_string());
    }
    let canonical_path = fs::canonicalize(&path)
        .map_err(|error| format!("benchmark request resolution failed: {}", error))?;
    let request_text = fs::read_to_string(&canonical_path).map_err(|error| {
        format!(
            "benchmark request read failed ({}): {}",
            canonical_path.display(),
            error
        )
    })?;
    serde_json::from_str::<serde_json::Value>(&request_text)
        .map_err(|error| format!("benchmark request JSON is invalid: {}", error))?;
    let snapshot = BenchmarkSessionSnapshot {
        request_path: canonical_path,
        request_text: request_text.clone(),
    };
    let mut guard = state.0.lock().map_err(|error| error.to_string())?;
    *guard = Some(snapshot);
    Ok(Some(request_text))
}

#[tauri::command]
fn write_benchmark_artifact(
    kind: String,
    content: String,
    state: tauri::State<'_, BenchmarkSessionState>,
) -> Result<(), String> {
    let snapshot = state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .clone()
        .ok_or_else(|| "benchmark request has not been initialized".to_string())?;
    let request_path = snapshot.request_path;
    let request: serde_json::Value = serde_json::from_str(&snapshot.request_text)
        .map_err(|error| format!("benchmark request JSON is invalid: {}", error))?;
    let field = match kind.as_str() {
        "result" => "result_path",
        "telemetry" => "telemetry_path",
        _ => return Err(format!("unsupported benchmark artifact kind: {}", kind)),
    };
    let target = request
        .get(field)
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| format!("benchmark request field {} is missing", field))?;
    let request_parent = request_path
        .parent()
        .ok_or_else(|| "benchmark request path has no parent".to_string())?;
    let target_parent = target
        .parent()
        .ok_or_else(|| "benchmark artifact path has no parent".to_string())?;
    let safe_request_parent = fs::canonicalize(request_parent)
        .map_err(|error| format!("benchmark request directory resolution failed: {}", error))?;
    let safe_target_parent = fs::canonicalize(target_parent)
        .map_err(|error| format!("benchmark artifact directory resolution failed: {}", error))?;
    if normalize_path_for_compare(&safe_request_parent)
        != normalize_path_for_compare(&safe_target_parent)
    {
        return Err("benchmark artifacts must stay beside the request file".to_string());
    }
    let target_name = target
        .file_name()
        .ok_or_else(|| "benchmark artifact path has no filename".to_string())?;
    let request_name = request_path
        .file_name()
        .ok_or_else(|| "benchmark request path has no filename".to_string())?;
    if target_name
        .to_string_lossy()
        .eq_ignore_ascii_case(&request_name.to_string_lossy())
    {
        return Err("benchmark artifact must not overwrite its request".to_string());
    }
    let other_field = if field == "result_path" {
        "telemetry_path"
    } else {
        "result_path"
    };
    if let Some(other_name) = request
        .get(other_field)
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Path::new(value).file_name())
    {
        if target_name
            .to_string_lossy()
            .eq_ignore_ascii_case(&other_name.to_string_lossy())
        {
            return Err("benchmark result and telemetry paths must differ".to_string());
        }
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|error| {
            format!(
                "benchmark artifact creation failed ({}): {}",
                target.display(),
                error
            )
        })?;
    file.write_all(content.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|error| {
            format!(
                "benchmark artifact write failed ({}): {}",
                target.display(),
                error
            )
        })
}

#[tauri::command]
fn finish_benchmark(app: tauri::AppHandle, exit_code: i32) {
    app.exit(exit_code);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLimits {
    pub context_window_tokens: u32,
    pub max_completion_tokens: u32,
}

/// 모델명에서 파라미터 크기를 감지하여 대형 모델 여부를 반환합니다.
fn is_large_language_model(model: &str) -> bool {
    let lower = model.to_lowercase();
    // 70B / 72B / 405B 계열 또는 알려진 대형 모델명
    lower.contains("70b") || lower.contains("72b") || lower.contains("405b")
        || lower.contains("dracarys") || lower.contains("llama-3.1-70")
        || lower.contains("llama-3.3-70") || lower.contains("llama-3-70")
        || lower.contains("mistral-large") || lower.contains("mixtral-8x22")
        || lower.contains("qwen2.5-72") || lower.contains("deepseek-r1")
        || lower.contains("deepseek-v3")
}

/// 중형 모델 (14B~34B) 감지
fn is_medium_language_model(model: &str) -> bool {
    let lower = model.to_lowercase();
    lower.contains("14b") || lower.contains("32b") || lower.contains("34b")
        || lower.contains("qwen2.5-14") || lower.contains("qwen2.5-32")
        || lower.contains("mixtral-8x7b")
}

#[tauri::command]
fn get_model_limits(provider_type: String, model: String) -> ModelLimits {
    let lower_provider = provider_type.to_lowercase();
    let large = is_large_language_model(&model);
    let medium = is_medium_language_model(&model);

    match lower_provider.as_str() {
        "anthropic" => ModelLimits {
            context_window_tokens: 200_000,
            max_completion_tokens: 16_384,
        },
        "gemini" => ModelLimits {
            context_window_tokens: 1_048_576,
            max_completion_tokens: 65_536,
        },
        // NVIDIA NIM (build.nvidia.com) — 모델별 실제 한도 반영
        "nvidia" => {
            if large {
                ModelLimits {
                    context_window_tokens: 128_000,
                    max_completion_tokens: 32_768,
                }
            } else if medium {
                ModelLimits {
                    context_window_tokens: 32_768,
                    max_completion_tokens: 16_384,
                }
            } else {
                ModelLimits {
                    context_window_tokens: 32_768,
                    max_completion_tokens: 8_192,
                }
            }
        },
        "openai" => {
            if large {
                ModelLimits { context_window_tokens: 128_000, max_completion_tokens: 16_384 }
            } else {
                ModelLimits { context_window_tokens: 128_000, max_completion_tokens: 8_192 }
            }
        },
        // Genesis 로컬 엔진
        "genesis" => ModelLimits {
            context_window_tokens: 128_000,
            max_completion_tokens: 16_384,
        },
        // Custom / 기타 OpenAI 호환 엔드포인트
        "custom" | _ => {
            if large {
                ModelLimits { context_window_tokens: 128_000, max_completion_tokens: 32_768 }
            } else if medium {
                ModelLimits { context_window_tokens: 32_768, max_completion_tokens: 16_384 }
            } else {
                ModelLimits { context_window_tokens: 32_768, max_completion_tokens: 8_192 }
            }
        },
    }
}

// ─── Tauri 앱 진입점 ──────────────────────────────────────────────────────────
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(PtySessionManager::default())
        .manage(ActiveProjectRoot(Mutex::new(None)))
        .manage(BenchmarkSessionState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_desktop_path,
            create_project_dir,
            write_project_file,
            set_active_project_root,
            clear_active_project_root,
            load_engine_model,
            unload_engine_model,
            auto_load_model,
            trigger_fine_tuning,
            get_training_status,

            // 범용 LLM 공급자 커맨드
            chat_with_provider,
            chat_with_history,
            test_provider_connection,

            // 신규 에이전트 커맨드
            select_directory,
            read_file,
            write_file,
            create_file,
            delete_file,
            rename_file,
            move_file,
            mkdir,
            list_directory,
            scan_directory,
            search_files,
            grep_search,
            run_command_sync,
            pty::spawn_pty_session,
            pty::write_pty,
            pty::resize_pty,
            pty::kill_pty,
            pty::list_pty_sessions,
            get_package_scripts,
            git_status,
            git_diff,
            read_benchmark_request,
            write_benchmark_artifact,
            finish_benchmark,
            get_model_limits
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
