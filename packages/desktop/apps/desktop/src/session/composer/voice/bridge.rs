//! One loopback page and one authenticated socket per call. The browser handles WebRTC;
//! provider credentials, server auth and the prompt destination stay in Rune.
use std::io::{self, BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

use opencode_kit::async_task::block_on_fast;
use opencode_kit::client::{
    Server, VoiceSessionRequest, VoiceTransport, VoiceTransportInput, VoiceTransportType,
    message_id,
};
use opencode_kit::model::Delivery;
use opencode_kit::prompt::Prompt;
use serde_json::{Value, json};
use tungstenite::handshake::server::{Request, Response};
use tungstenite::{Message, WebSocket};

use super::Event;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Socket = WebSocket<TcpStream>;

pub(super) struct Host<'a> {
    pub server: Server,
    pub main: String,
    pub directory: String,
    pub commands: Receiver<String>,
    pub socket: &'a std::sync::OnceLock<TcpStream>,
    pub notify: &'a dyn Fn(Event),
}

pub(super) fn run(listener: TcpListener, secret: &str, host: &Host<'_>) -> Result<()> {
    let mut viewing = host.main.clone();
    let Some(mut socket) = connect(listener, secret, host, &mut viewing)? else {
        return Ok(());
    };
    let _ = host.socket.set(socket.get_ref().try_clone()?);
    let result = call(&mut socket, host, &mut viewing);
    if let Err(error) = &result {
        let _ = send(&mut socket, json!({"error": error.to_string()}));
    }
    let _ = socket.close(None);
    result
}

fn connect(
    listener: TcpListener,
    secret: &str,
    host: &Host<'_>,
    viewing: &mut String,
) -> Result<Option<Socket>> {
    let address = listener.local_addr()?.to_string();
    let origin = format!("http://{address}");
    let until = Instant::now() + Duration::from_secs(60);
    while Instant::now() < until {
        match host.commands.try_recv() {
            Err(TryRecvError::Disconnected) => return Ok(None),
            Ok(id) => *viewing = id,
            Err(TryRecvError::Empty) => {}
        }
        let (mut stream, _) = match listener.accept() {
            Ok(pair) => pair,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        stream.set_write_timeout(Some(Duration::from_secs(3)))?;
        let mut prefix = [0; 6];
        if !matches!(stream.peek(&mut prefix), Ok(6)) {
            continue;
        }
        if &prefix == b"GET / " {
            let _ = page(&mut stream, &address);
            continue;
        }
        if &prefix != b"GET /c" {
            continue;
        }
        let check = |req: &Request, response: Response| {
            let headers = req.headers();
            if req.uri().path() != "/call"
                || headers.get("host").and_then(|h| h.to_str().ok()) != Some(address.as_str())
                || headers.get("origin").and_then(|h| h.to_str().ok()) != Some(origin.as_str())
            {
                return Err(tungstenite::http::Response::builder()
                    .status(403)
                    .body(None)
                    .unwrap());
            }
            Ok(response)
        };
        let config = tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(128 * 1024))
            .max_frame_size(Some(128 * 1024));
        if let Ok(mut socket) = tungstenite::accept_hdr_with_config(stream, check, Some(config))
            && matches!(socket.read(), Ok(Message::Text(key)) if key.as_str() == secret)
        {
            socket
                .get_ref()
                .set_read_timeout(Some(Duration::from_millis(250)))?;
            return Ok(Some(socket));
        }
    }
    Err("Voice window did not connect".into())
}

fn page(stream: &mut TcpStream, address: &str) -> io::Result<()> {
    let mut reader = io::BufReader::new((&mut *stream).take(8192));
    let mut line = String::new();
    let mut host = None;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line == "\r\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("host")
        {
            host = Some(value.trim().to_owned());
        }
    }
    if host.as_deref() != Some(address) {
        return Ok(());
    }
    let html = include_str!("call.html");
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\
        Content-Security-Policy: default-src 'none'; connect-src ws://{address}; media-src blob:; \
        script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'\r\n\
        Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\
        Content-Length: {}\r\n\r\n{html}",
        html.len()
    )
}

fn send(socket: &mut Socket, value: Value) -> Result<()> {
    socket.send(Message::Text(value.to_string().into()))?;
    Ok(())
}

enum Phase {
    Choosing,
    Live,
    ChatGPT {
        call: String,
        events: Receiver<std::result::Result<Value, String>>,
    },
}

fn call(socket: &mut Socket, host: &Host<'_>, viewing: &mut String) -> Result<()> {
    let mut offer = block_on_fast(host.server.voice_models(Some(&host.directory)))?;
    offer.models.retain(|m| {
        m.available
            && m.transports.contains(&VoiceTransportType::WebRtc)
            && (m.engine == "openai-live" || m.model == "chatgpt-live")
    });
    let models: Vec<_> = offer
        .models
        .iter()
        .map(|m| json!({"id":m.model,"name":m.name,"provider":m.provider}))
        .collect();
    send(
        socket,
        json!({"models":models,"default":offer.default,"main":host.main}),
    )?;
    let mut phase = Phase::Choosing;
    let result = (|| -> Result<()> {
        loop {
            match host.commands.try_recv() {
                Err(TryRecvError::Disconnected) => return Ok(()),
                Ok(id) => {
                    *viewing = id;
                    if let Phase::ChatGPT { call, .. } = &phase {
                        block_on_fast(host.server.view_voice_call(call, viewing))?;
                    }
                }
                Err(TryRecvError::Empty) => {}
            }
            if let Phase::ChatGPT { events, .. } = &phase {
                match events.try_recv() {
                    Ok(batch) => {
                        let batch = batch?;
                        for event in batch["events"].as_array().into_iter().flatten() {
                            if event["type"] == "open"
                                && let Some(id) = event["sessionID"].as_str()
                            {
                                (host.notify)(Event::Open(id.to_owned()));
                            }
                        }
                        send(socket, json!({"events":batch["events"]}))?;
                        if batch["closed"] == true {
                            return Ok(());
                        }
                    }
                    Err(TryRecvError::Disconnected) => return Ok(()),
                    Err(TryRecvError::Empty) => {}
                }
            }
            let text = match socket.read() {
                Ok(Message::Text(text)) => text,
                Ok(Message::Close(_)) | Err(tungstenite::Error::ConnectionClosed) => return Ok(()),
                Ok(_) => continue,
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let data: Value = serde_json::from_str(&text)?;
            match (&phase, data["type"].as_str()) {
                (Phase::Choosing, Some("join")) => {
                    let model = offer
                        .models
                        .iter()
                        .find(|m| data["model"] == m.model)
                        .ok_or("Unknown voice model")?;
                    let sdp = data["sdp"].as_str().ok_or("Missing offer")?;
                    let answer = if model.model == "chatgpt-live" {
                        let started = block_on_fast(host.server.start_voice_call(
                            sdp,
                            &host.directory,
                            &host.main,
                        ))?;
                        let call = started["call"].as_str().ok_or("Missing call")?.to_owned();
                        let (out, events) = mpsc::sync_channel(4);
                        phase = Phase::ChatGPT {
                            call: call.clone(),
                            events,
                        };
                        if *viewing != host.main {
                            block_on_fast(host.server.view_voice_call(&call, viewing))?;
                        }
                        let server = host.server.clone();
                        std::thread::Builder::new()
                            .name("voice-events".into())
                            .spawn(move || poll(server, &call, out))?;
                        started["sdp"].as_str().ok_or("Missing answer")?.to_owned()
                    } else {
                        let req = live_request(&model.model, sdp);
                        let Some(VoiceTransport::WebRtc { sdp }) = block_on_fast(
                            host.server
                                .create_voice_session(&req, Some(&host.directory)),
                        )?
                        else {
                            return Err("Missing WebRTC answer".into());
                        };
                        phase = Phase::Live;
                        sdp
                    };
                    send(socket, json!({"answer":answer}))?;
                }
                (Phase::Live, Some("send_message")) => {
                    let instruction = data["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or("Empty instruction")?;
                    let prompt = Prompt {
                        id: Some(message_id()),
                        text: instruction.to_owned(),
                        delivery: Some(if data["delivery"] == "queue" {
                            Delivery::Queue
                        } else {
                            Delivery::Steer
                        }),
                        ..Prompt::default()
                    };
                    let result = block_on_fast(host.server.send(&host.main, &prompt));
                    send(
                        socket,
                        json!({"result":data["id"],"admitted":result.is_ok()}),
                    )?;
                }
                _ => return Err("Unexpected voice event".into()),
            }
        }
    })();
    if let Phase::ChatGPT { call, .. } = phase {
        block_on_fast(host.server.stop_voice_call(&call))?;
    }
    result
}

fn poll(server: Server, call: &str, out: mpsc::SyncSender<std::result::Result<Value, String>>) {
    let mut after = 0;
    loop {
        let batch = block_on_fast(server.voice_call_events(call, after)).map_err(|e| e.to_string());
        let done = match &batch {
            Ok(data) => {
                if let Some(seq) = data["events"]
                    .as_array()
                    .and_then(|a| a.last())
                    .and_then(|e| e["seq"].as_u64())
                {
                    after = seq;
                }
                data["closed"] == true
            }
            Err(_) => true,
        };
        if out.send(batch).is_err() || done {
            break;
        }
    }
}

// Match packages/app/src/voice/transport.ts, exposing only the main-session handoff.
fn live_request(model: &str, sdp: &str) -> VoiceSessionRequest {
    VoiceSessionRequest {
        model: model.to_owned(),
        transport: VoiceTransportInput::WebRtc {
            sdp: sdp.to_owned(),
            dcid: Some(4),
        },
        session: Some(json!({
            "model": model,
            "instructions": "You are OpenCode. Speak briefly in the user's language. Wait for the user. Delegate coding and work requests immediately to Responses. Ignore background speech. Never claim work happened without confirmation.",
            "audio": {"output":{"voice":"marin"}},
            "delegation": {"type":"responses","responses":{
                "model":"gpt-6.1-sol","reasoning":{"effort":"low"},
                "instructions":"Use send_message for explicit work requests only. The destination is the main session where the user started this call. Write a clear instruction in the user's language, preserving scope. Clarify ambiguous speech. Report admission only, never completion. Never resend uncertain requests.",
                "tools":[{"type":"function","name":"send_message","strict":false,"description":"Send work to the main session.",
                    "parameters":{"type":"object","properties":{"text":{"type":"string"},"delivery":{"type":"string","enum":["steer","queue"],"description":"Steer unless the user asks to queue."}},"required":["text"],"additionalProperties":false}}]
            }}
        })),
    }
}
