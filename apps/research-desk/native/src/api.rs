//! The contract with Research Desk's server (`server.ts`), the same routes the web pages use. Blocking calls:
//! the window runs them on background threads, never on the UI thread.

use std::io::{BufRead, BufReader};

use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct DeskState {
    pub version: String,
    pub model: String,
    pub busy: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HistoryItem {
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub tools: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Model {
    pub provider: String,
    #[serde(rename = "modelId")]
    pub model_id: String,
    #[serde(default)]
    pub label: Option<String>,
}

impl Model {
    pub fn name(&self) -> String {
        self.label.clone().unwrap_or_else(|| format!("{}/{}", self.provider, self.model_id))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Models {
    pub current: Model,
    pub options: Vec<Model>,
}

/// A note overwrite waiting for an answer. The agent's call is parked until then, even across restarts.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Approval {
    pub id: String,
    pub file: String,
    #[serde(default)]
    pub title: String,
    pub proposed: String,
    pub existing: String,
}

/// One event of a streamed answer (`POST /api/ask`).
#[derive(Clone, Debug, PartialEq)]
pub enum AskEvent {
    Text(String),
    Tool(String),
    /// The server's broker switched provider for this question.
    Model { model: Model, reason: String },
    Done,
    Error { reason: String, detail: Option<String> },
}

impl AskEvent {
    fn from_json(value: &Value) -> Option<AskEvent> {
        let field = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_owned);
        Some(match value.get("type")?.as_str()? {
            "text" => AskEvent::Text(field("delta")?),
            "tool" => AskEvent::Tool(field("name")?),
            "model" => AskEvent::Model {
                model: serde_json::from_value(value.get("model")?.clone()).ok()?,
                reason: field("reason").unwrap_or_default(),
            },
            "done" => AskEvent::Done,
            "error" => AskEvent::Error { reason: field("reason").unwrap_or_else(|| "error".into()), detail: field("detail") },
            _ => return None,
        })
    }
}

/// Reads server-sent events: `data: {json}` lines separated by blank lines. Unknown events are skipped.
pub fn read_events(reader: impl BufRead, mut on_event: impl FnMut(AskEvent)) -> std::io::Result<()> {
    for line in reader.lines() {
        let line = line?;
        if let Some(data) = line.strip_prefix("data: ") {
            if let Some(event) = serde_json::from_str::<Value>(data).ok().as_ref().and_then(AskEvent::from_json) {
                on_event(event);
            }
        }
    }
    Ok(())
}

#[derive(Clone)]
pub struct Client {
    base: String,
    agent: ureq::Agent,
}

impl Client {
    /// `base` is the server's address, such as `http://127.0.0.1:4321`. It is also sent as `Origin` on every
    /// request that changes something: the server refuses those from anywhere else.
    pub fn new(base: &str) -> Client {
        let agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
        Client { base: base.trim_end_matches('/').to_owned(), agent }
    }

    fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, String> {
        let mut res = self.agent.get(format!("{}{path}", self.base)).call().map_err(|e| offline(&self.base, e))?;
        if !res.status().is_success() {
            return Err(format!("{path}: HTTP {}", res.status().as_u16()));
        }
        res.body_mut().read_json::<T>().map_err(|e| format!("{path}: {e}"))
    }

    fn post(&self, path: &str, body: Value) -> Result<Value, String> {
        let mut res = self
            .agent
            .post(format!("{}{path}", self.base))
            .header("Origin", &self.base)
            .send_json(body)
            .map_err(|e| offline(&self.base, e))?;
        let ok = res.status().is_success();
        let value = res.body_mut().read_json::<Value>().unwrap_or(Value::Null);
        if ok { Ok(value) } else { Err(error_text(&value, res.status().as_u16())) }
    }

    pub fn state(&self) -> Result<DeskState, String> {
        self.get("/api/state")
    }

    pub fn history(&self) -> Result<Vec<HistoryItem>, String> {
        self.get("/api/history")
    }

    pub fn models(&self) -> Result<Models, String> {
        self.get("/api/models")
    }

    pub fn approvals(&self) -> Result<Vec<Approval>, String> {
        self.get("/api/approvals")
    }

    pub fn set_model(&self, model: &Model) -> Result<Model, String> {
        let value = self.post("/api/model", json!({ "provider": model.provider, "modelId": model.model_id }))?;
        serde_json::from_value(value.get("current").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())
    }

    pub fn decide(&self, id: &str, allow: bool) -> Result<(), String> {
        let path = format!("/api/approvals/{}", encode(id));
        self.post(&path, json!({ "allow": allow })).map(|_| ())
    }

    /// Asks a question and calls `on_event` for each event as the answer streams. `request_id` makes the question
    /// exactly-once on the server, so a retry with the same id never asks the model twice.
    pub fn ask(&self, content: &str, request_id: &str, on_event: impl FnMut(AskEvent)) -> Result<(), String> {
        let res = self
            .agent
            .post(format!("{}/api/ask", self.base))
            .header("Origin", &self.base)
            .send_json(json!({ "content": content, "requestId": request_id }))
            .map_err(|e| offline(&self.base, e))?;
        let status = res.status().as_u16();
        if !(200..300).contains(&status) {
            let value = res.into_body().read_json::<Value>().unwrap_or(Value::Null);
            return Err(error_text(&value, status));
        }
        read_events(BufReader::new(res.into_body().into_reader()), on_event).map_err(|e| format!("The answer stream broke: {e}"))
    }
}

fn offline(base: &str, error: ureq::Error) -> String {
    format!("Can't reach Research Desk at {base} ({error}). Start it with `node server.ts`, or set DESK_URL.")
}

fn error_text(value: &Value, status: u16) -> String {
    value.get("error").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("HTTP {status}"))
}

/// Percent-encodes a path segment.
fn encode(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_events_of_a_streamed_answer_and_skips_unknown_ones() {
        let stream = concat!(
            "data: {\"type\":\"text\",\"delta\":\"Hello\"}\n\n",
            "data: {\"type\":\"tool\",\"name\":\"save_note\"}\n\n",
            "data: {\"type\":\"future\",\"x\":1}\n\n",
            "data: not json\n\n",
            "data: {\"type\":\"model\",\"model\":{\"provider\":\"openai\",\"modelId\":\"gpt-5.4-mini\"},\"reason\":\"credits\"}\n\n",
            "data: {\"type\":\"error\",\"reason\":\"model_error\",\"detail\":\"402\"}\n\n",
            "data: {\"type\":\"done\"}\n\n",
        );
        let mut events = Vec::new();
        read_events(stream.as_bytes(), |e| events.push(e)).unwrap();
        assert_eq!(events, vec![
            AskEvent::Text("Hello".into()),
            AskEvent::Tool("save_note".into()),
            AskEvent::Model { model: Model { provider: "openai".into(), model_id: "gpt-5.4-mini".into(), label: None }, reason: "credits".into() },
            AskEvent::Error { reason: "model_error".into(), detail: Some("402".into()) },
            AskEvent::Done,
        ]);
    }

    #[test]
    fn encodes_approval_ids_as_one_path_segment() {
        assert_eq!(encode("a b/c%"), "a%20b%2Fc%25");
        assert_eq!(encode("abc-123_.~"), "abc-123_.~");
    }
}
