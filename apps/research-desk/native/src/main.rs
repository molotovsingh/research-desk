//! Research Desk as a native desktop app, built with Rune (github.com/anomalyco/rune). It is one more front end
//! over the same server the web pages use: run `node server.ts`, then this app. Everything durable stays in the
//! server; this window only shows the conversation, streams answers, and asks before a note is overwritten.
//!
//! `cargo run` opens the window (DESK_URL picks the server, default http://127.0.0.1:4321).
//! `cargo run -- --snap out.png --scene conversation` renders a demo scene headlessly, with no server.

#![forbid(unsafe_code)]

mod api;

use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use api::{Approval, AskEvent, Client, HistoryItem, Model};
use rune::tok::{self, radius, type_, Theme};
use rune::{App, AppHandle, AppSpec, Cx, El, ScrollSpec, TextEdit, col, el, row, text, text_input};
use rune_kit::markdown::{Markdown, MarkdownStyle};

/// The answer being written right now.
#[derive(Default)]
struct Live {
    question: String,
    text: String,
    tools: Vec<String>,
}

struct State {
    client: Client,
    handle: Option<AppHandle<State>>,
    version: String,
    model: String,
    models: Vec<Model>,
    picking_model: bool,
    /// The server is answering a question (from this window or another front end).
    server_busy: Option<String>,
    history: Vec<HistoryItem>,
    live: Option<Live>,
    approvals: Vec<Approval>,
    draft: TextEdit,
    notice: Option<String>,
    error: Option<String>,
    connected: bool,
}

impl State {
    fn new(client: Client, handle: Option<AppHandle<State>>) -> State {
        State {
            client,
            handle,
            version: String::new(),
            model: String::new(),
            models: Vec::new(),
            picking_model: false,
            server_busy: None,
            history: Vec::new(),
            live: None,
            approvals: Vec::new(),
            draft: TextEdit::new(""),
            notice: None,
            error: None,
            connected: false,
        }
    }

    fn busy(&self) -> bool {
        self.live.is_some() || self.server_busy.is_some()
    }
}

fn request_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("native-{nanos}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

// --- Background work: every network call runs off the UI thread and reports back with `handle.update` ---

/// Loads the version, model, model list and conversation.
fn refresh(handle: AppHandle<State>, client: Client) {
    thread::spawn(move || {
        let loaded = (|| Ok::<_, String>((client.state()?, client.history()?, client.models()?)))();
        handle.update(move |s, _| match loaded {
            Ok((state, history, models)) => {
                s.connected = true;
                s.version = state.version;
                s.model = models.current.name();
                s.models = models.options;
                s.server_busy = state.busy;
                if s.live.is_none() {
                    s.history = history;
                }
                if s.error.as_deref().is_some_and(|e| e.starts_with("Can't reach")) {
                    s.error = None;
                }
            }
            Err(error) => {
                s.connected = false;
                s.error = Some(error);
            }
        });
    });
}

/// Every 1.5 s, like the web pages: pending approvals (they survive restarts, so they are asked for, not only
/// streamed) and whether the server is busy. Reconnects after the server comes back.
fn poll_forever(handle: AppHandle<State>, client: Client) {
    thread::spawn(move || loop {
        let approvals = client.approvals();
        let state = client.state();
        let h = handle.clone();
        let c = client.clone();
        handle.update_if(move |s, _| {
            let before = (s.connected, s.approvals.len(), s.server_busy.clone());
            match (approvals, state) {
                (Ok(approvals), Ok(state)) => {
                    if !s.connected {
                        refresh(h, c);
                    }
                    s.approvals = approvals;
                    s.server_busy = state.busy;
                }
                (Err(error), _) | (_, Err(error)) => {
                    s.connected = false;
                    s.error = Some(error);
                }
            }
            before != (s.connected, s.approvals.len(), s.server_busy.clone())
        });
        thread::sleep(Duration::from_millis(1500));
    });
}

fn send(s: &mut State) {
    let question = s.draft.text.trim().to_owned();
    if question.is_empty() || s.busy() || !s.connected {
        return;
    }
    let Some(handle) = s.handle.clone() else { return };
    s.draft.clear();
    s.error = None;
    s.notice = None;
    s.live = Some(Live { question: question.clone(), ..Live::default() });
    let client = s.client.clone();
    thread::spawn(move || {
        let id = request_id();
        let streamer = handle.clone();
        let result = client.ask(&question, &id, |event| streamer.update(move |s, _| apply(s, event)));
        // The saved conversation is the truth: reload it, then drop the live copy.
        let history = client.history();
        handle.update(move |s, _| {
            if let Err(error) = result {
                s.error = Some(error);
            }
            if let Ok(history) = history {
                s.history = history;
            }
            s.live = None;
        });
    });
}

fn apply(s: &mut State, event: AskEvent) {
    match event {
        AskEvent::Text(delta) => {
            if let Some(live) = s.live.as_mut() {
                live.text.push_str(&delta);
            }
        }
        AskEvent::Tool(name) => {
            if let Some(live) = s.live.as_mut() {
                live.tools.push(name);
            }
        }
        AskEvent::Model { model, reason } => {
            s.model = model.name();
            s.notice = Some(format!("Switched to {} ({reason})", model.name()));
        }
        AskEvent::Error { reason, detail } => {
            s.error = Some(match detail {
                Some(detail) => format!("Unanswered ({reason}): {detail}"),
                None => format!("Unanswered ({reason})"),
            });
        }
        AskEvent::Done => {}
    }
}

fn choose_model(s: &mut State, model: Model) {
    s.picking_model = false;
    let (Some(handle), client) = (s.handle.clone(), s.client.clone()) else { return };
    thread::spawn(move || {
        let result = client.set_model(&model);
        handle.update(move |s, _| match result {
            Ok(current) => s.model = current.name(),
            Err(error) => s.error = Some(error),
        });
    });
}

fn decide(s: &mut State, id: String, allow: bool) {
    s.approvals.retain(|a| a.id != id); // the next poll brings it back if the answer didn't land
    let (Some(handle), client) = (s.handle.clone(), s.client.clone()) else { return };
    thread::spawn(move || {
        if let Err(error) = client.decide(&id, allow) {
            handle.update(move |s, _| s.error = Some(error));
        }
    });
}

// --- The window ---

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let t = tok::theme(dark);
    let mut page = col().w_full().h_full().fill(t.bg).child(header(s, t, dark));
    if s.picking_model {
        page = page.child(model_list(s, t));
    }
    for (key, message, color) in [("notice", &s.notice, t.text_secondary), ("error", &s.error, tok::accent(3, dark))] {
        if let Some(message) = message {
            page = page.child(
                row().key(key).w_full().px(16.0).h(30.0).center_y()
                    .child(text(message.clone()).font(type_::LABEL).color(color).truncate()),
            );
        }
    }
    page.child(conversation(s, t, dark))
        .child(approval_cards(s, t, dark))
        .child(composer(s, t, dark))
}

fn header(s: &State, t: Theme, dark: bool) -> El {
    let title = row().gap(8.0).center_y()
        .child(text("Research Desk").font(type_::TITLE).color(t.text))
        .child(text(if s.version.is_empty() { String::new() } else { format!("v{}", s.version) }).font(type_::LABEL).color(t.text_secondary));
    let status = if !s.connected {
        "offline"
    } else if s.busy() {
        "answering…"
    } else {
        "ready"
    };
    let model = el().key("model-button").role("button").label("Choose model").focusable(true)
        .h(28.0).px(10.0).center().radius(radius::SM).fill(t.control_off)
        .child(text(if s.model.is_empty() { "model".to_owned() } else { format!("{} ▾", s.model) }).font(type_::LABEL).color(t.text))
        .on_press(|s: &mut State| s.picking_model = !s.picking_model);
    row().key("header").w_full().h(48.0).px(16.0).center_y().justify_between().fill(t.card)
        .child(title)
        .child(row().gap(10.0).center_y()
            .child(text(status).key("status").font(type_::LABEL).color(if s.connected { t.text_secondary } else { tok::accent(3, dark) }))
            .child(model))
}

fn model_list(s: &State, t: Theme) -> El {
    let mut list = col().key("models").w_full().px(16.0).py(8.0).gap(4.0).fill(t.card);
    for (i, model) in s.models.iter().enumerate() {
        let chosen = model.clone();
        list = list.child(
            row().key(format!("model-{i}")).role("button").focusable(true).h(28.0).px(10.0).center_y().radius(radius::SM)
                .fill(t.bg)
                .child(text(model.name()).font(type_::LABEL).color(t.text))
                .on_press(move |s: &mut State| choose_model(s, chosen.clone())),
        );
    }
    list
}

fn user_bubble(key: String, question: &str, dark: bool, t: Theme) -> El {
    row().key(key).w_full().justify_end().child(
        el().max_w(560.0).shrink().padding(10.0).radius(radius::LG).fill(tok::accent(0, dark).alpha(0.18))
            .child(text(question.to_owned()).font(type_::BODY).color(t.text).shrink().wrap()),
    )
}

fn answer(key: String, markdown: &str, tools: &[String], streaming: bool, dark: bool, t: Theme) -> El {
    let mut block = col().key(key).w_full().gap(6.0);
    if !tools.is_empty() {
        block = block.child(text(format!("Used: {}", tools.join(", "))).font(type_::LABEL).color(t.text_secondary));
    }
    if markdown.is_empty() {
        block.child(text(if streaming { "Thinking…" } else { "(no text)" }).font(type_::BODY).color(t.text_secondary))
    } else {
        block.child(col().w_full().child(Markdown::new(markdown).streaming(streaming).render(&MarkdownStyle::neutral(dark))))
    }
}

fn conversation(s: &State, t: Theme, dark: bool) -> El {
    let mut list = col().key("conversation").w_full().padding(16.0).gap(14.0);
    if s.history.is_empty() && s.live.is_none() {
        list = list.child(text(if s.connected {
            "Ask a question. Answers are saved as they stream, so even a crash loses nothing."
        } else {
            "Waiting for the Research Desk server…"
        }).key("empty").font(type_::BODY).color(t.text_secondary));
    }
    for (i, item) in s.history.iter().enumerate() {
        list = list.child(if item.role == "user" {
            user_bubble(format!("msg-{i}"), &item.text, dark, t)
        } else {
            answer(format!("msg-{i}"), &item.text, &item.tools, false, dark, t)
        });
    }
    if let Some(live) = &s.live {
        list = list.child(user_bubble("live-question".into(), &live.question, dark, t))
            .child(answer("live-answer".into(), &live.text, &live.tools, true, dark, t));
    }
    list.scroll(ScrollSpec::stick_bottom()).grow(1.0).shrink().min_h(0.0)
}

/// First lines of a note, so a card stays a card.
fn excerpt(note: &str) -> String {
    const LINES: usize = 8;
    let lines: Vec<&str> = note.lines().collect();
    let mut out = lines.iter().take(LINES).copied().collect::<Vec<_>>().join("\n");
    if lines.len() > LINES {
        out.push_str(&format!("\n… ({} more lines)", lines.len() - LINES));
    }
    out
}

fn approval_cards(s: &State, t: Theme, dark: bool) -> El {
    let mut cards = col().key("approvals").w_full().px(16.0).gap(8.0);
    for (i, approval) in s.approvals.iter().enumerate() {
        let (yes, no) = (approval.id.clone(), approval.id.clone());
        let side = |label: &str, body: &str| {
            col().grow(1.0).shrink().gap(4.0).min_h(0.0)
                .child(text(label.to_owned()).font(type_::SECTION).color(t.text_secondary))
                .child(text(excerpt(body)).font(type_::BODY.mono()).color(t.text).shrink().wrap())
        };
        let buttons = row().gap(8.0).justify_end().w_full()
            .child(el().key(format!("keep-{i}")).role("button").label("Keep current").focusable(true)
                .h(30.0).px(12.0).center().radius(radius::SM).fill(t.control_off)
                .child(text("Keep current").font(type_::LABEL).color(t.text))
                .on_press(move |s: &mut State| decide(s, no.clone(), false)))
            .child(el().key(format!("approve-{i}")).role("button").label("Approve").focusable(true)
                .h(30.0).px(12.0).center().radius(radius::SM).fill(tok::accent(0, dark))
                .child(text("Approve").font(type_::LABEL).color(rune::Color::WHITE))
                .on_press(move |s: &mut State| decide(s, yes.clone(), true)));
        cards = cards.child(
            col().key(format!("approval-{i}")).w_full().padding(12.0).gap(10.0).radius(radius::LG).fill(t.card)
                .border(1.0, t.card_border)
                .child(text(format!("Overwrite research/{}?", approval.file)).font(type_::TITLE).color(t.text))
                .child(row().w_full().gap(12.0).child(side("Current", &approval.existing)).child(side("Proposed", &approval.proposed)))
                .child(buttons),
        );
    }
    cards
}

fn composer(s: &State, t: Theme, dark: bool) -> El {
    let busy = s.busy() || !s.connected;
    let field = text_input(&s.draft, type_::BODY).key("question").label("Question")
        .placeholder(if !s.connected { "Waiting for the server…" } else if busy { "Answering…" } else { "Ask a question" }, t.text_secondary).color(t.text)
        .grow(1.0).h(40.0).padding(10.0).radius(radius::MD).fill(t.card)
        .on_edit(|s: &mut State| &mut s.draft)
        .on_submit(|s: &mut State, _| send(s));
    let button = el().key("send").role("button").label("Send").focusable(true)
        .h(40.0).px(16.0).center().radius(radius::MD)
        .fill(if busy { t.control_off } else { tok::accent(0, dark) })
        .child(text("Send").font(type_::LABEL).color(if busy { t.text_secondary } else { rune::Color::WHITE }))
        .on_press(|s: &mut State| send(s));
    row().key("composer").w_full().padding(16.0).gap(8.0).child(field).child(button)
}

// --- Demo scenes for headless checks (`--snap out.png --scene NAME`), with invented content and no server ---

fn demo(s: &mut State) {
    s.connected = true;
    s.version = "2.1.0".into();
    s.model = "DeepSeek V4.1 Flash".into();
    s.history = vec![
        HistoryItem { role: "user".into(), text: "What is a CRDT? Save a note.".into(), tools: vec![] },
        HistoryItem {
            role: "assistant".into(),
            text: "A **CRDT** (conflict-free replicated data type) lets replicas change independently and still converge.\n\n| Kind | Example |\n|---|---|\n| State-based | G-Counter |\n| Operation-based | RGA list |\n\nSaved to `research/crdts.md`.".into(),
            tools: vec!["save_note".into()],
        },
    ];
}

fn demo_streaming(s: &mut State) {
    demo(s);
    s.live = Some(Live { question: "And how do they merge?".into(), text: "Each replica keeps a state that only grows, and a merge takes".into(), tools: vec![] });
}

fn demo_approval(s: &mut State) {
    demo(s);
    s.approvals = vec![Approval {
        id: "demo".into(),
        file: "crdts.md".into(),
        title: "CRDTs".into(),
        existing: "# CRDTs\n\nReplicas converge without coordination.".into(),
        proposed: "# CRDTs\n\nReplicas converge without coordination.\n\n## Merging\n\nA merge is commutative, associative and idempotent.".into(),
    }];
}

fn main() {
    let base = std::env::var("DESK_URL").unwrap_or_else(|_| "http://127.0.0.1:4321".into());
    let client = Client::new(&base);
    let spec = AppSpec {
        scenes: &[("conversation", demo), ("streaming", demo_streaming), ("approval", demo_approval)],
        ..AppSpec::new("Research Desk", (760.0, 640.0), || unreachable!(), view)
    };
    let app = App::new(spec);
    let handle = app.handle();
    let init_handle = handle.clone();
    let init_client = client.clone();
    app.init(move || State::new(init_client, Some(init_handle)))
        .on_ready(move |_| {
            refresh(handle.clone(), client.clone());
            poll_forever(handle.clone(), client.clone());
        })
        .run();
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    fn runtime(setup: fn(&mut State)) -> Runtime<State> {
        let mut state = State::new(Client::new("http://127.0.0.1:9"), None);
        setup(&mut state);
        let mut rt = Runtime::new(state, view, (760.0, 640.0), Env { system_dark: false, scale: 2.0 });
        rt.frame(0.0);
        rt
    }

    #[test]
    fn shows_the_conversation_and_the_streaming_answer() {
        let rt = runtime(demo_streaming);
        for key in ["header", "msg-0", "msg-1", "live-question", "live-answer", "composer"] {
            assert!(rt.find(key).is_some(), "{key} is on screen");
        }
    }

    #[test]
    fn streamed_events_build_the_live_answer() {
        let mut s = State::new(Client::new("http://127.0.0.1:9"), None);
        s.live = Some(Live::default());
        apply(&mut s, AskEvent::Text("Hello, ".into()));
        apply(&mut s, AskEvent::Tool("save_note".into()));
        apply(&mut s, AskEvent::Text("world".into()));
        let live = s.live.as_ref().unwrap();
        assert_eq!(live.text, "Hello, world");
        assert_eq!(live.tools, vec!["save_note".to_string()]);
        apply(&mut s, AskEvent::Error { reason: "model_error".into(), detail: Some("402".into()) });
        assert_eq!(s.error.as_deref(), Some("Unanswered (model_error): 402"));
    }

    #[test]
    fn an_approval_card_has_both_answers_and_answering_removes_it() {
        let mut rt = runtime(demo_approval);
        assert!(rt.find("approve-0").is_some() && rt.find("keep-0").is_some());
        let (x, y) = rt.find("keep-0").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.state.approvals.is_empty(), "the card goes away at once; the server keeps the decision");
    }

    #[test]
    fn nothing_is_sent_while_an_answer_is_running() {
        let mut s = State::new(Client::new("http://127.0.0.1:9"), None);
        s.draft = TextEdit::new("second question");
        s.connected = true;
        s.server_busy = Some("first question".into());
        send(&mut s);
        assert!(s.live.is_none() && s.draft.text == "second question", "the draft stays until the server is free");
    }

    #[test]
    fn nothing_is_sent_while_the_server_is_unreachable() {
        let mut s = State::new(Client::new("http://127.0.0.1:9"), None);
        s.draft = TextEdit::new("a question");
        send(&mut s);
        assert!(s.live.is_none() && s.draft.text == "a question");
    }

    #[test]
    fn long_notes_are_cut_to_an_excerpt() {
        let note = (1..=12).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let cut = excerpt(&note);
        assert!(cut.starts_with("line 1\n") && cut.ends_with("… (4 more lines)"));
    }
}
