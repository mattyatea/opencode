//! Native PCM capture for the fork's incremental MLX protocol.
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::Duration;

use opencode_kit::async_task::block_on_fast;
use opencode_kit::client::{Server, session_id};
use opencode_plugin_runtime::audio::capture::{ActiveCapture, CaptureConfig};
use serde_json::{Value, json};

use super::{Heard, MlxCommand, MlxWorker, Problem};
use crate::settings::DictationSettings;
use crate::{App, Source};

pub(super) fn worker(app: &App) -> MlxWorker {
    let own = crate::servers::runtime::own_server();
    let session = match &*app.source {
        Source::Live { server, .. } => Some(server.clone()),
        Source::Fixture => None,
    };
    let prefs = app.settings.dictation.clone();
    Box::new(move |commands, emit| {
        let (tx, audio) = mpsc::channel();
        let (demand, rx) = mpsc::channel();
        std::thread::spawn(move || capture(commands, tx, rx));
        let result = (|| {
            // Capture while probing, but choose a single destination before uploading any PCM.
            let server = block_on_fast(Server::dictation_target(own.as_ref(), session.as_ref()))
                .ok_or("MLX dictation requires an Apple Silicon server with the dictation flag enabled.")?;
            record(server, &prefs, audio, demand, emit)
        })();
        if let Err(says) = result {
            emit(Heard::Failed(Problem { says, fix: None }));
        }
    })
}

enum Audio {
    Ready,
    Partial(Vec<i16>),
    Final { samples: Vec<i16>, cleanup: bool, commands: Receiver<MlxCommand> },
    Failed(String),
}

// Capture and Stop must remain responsive during model download and inference. Leave samples
// in Rune's bounded buffer until the consumer asks for another chunk.
fn capture(commands: Receiver<MlxCommand>, audio: mpsc::Sender<Audio>, demand: Receiver<()>) {
    let mic = match ActiveCapture::start(CaptureConfig { max_seconds: 600, ..Default::default() }) {
        Ok(mic) => mic,
        Err(error) => {
            let _ = audio.send(Audio::Failed(error));
            return;
        }
    };
    if audio.send(Audio::Ready).is_err() {
        return;
    }
    loop {
        match commands.recv_timeout(Duration::from_millis(150)) {
            Ok(MlxCommand::Cancel) | Err(RecvTimeoutError::Disconnected) => return,
            Ok(MlxCommand::Stop { cleanup }) => {
                let _ = audio.send(Audio::Final { samples: mic.take_samples(), cleanup, commands });
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        if mic.is_ended() {
            let _ = audio.send(Audio::Failed("Microphone disconnected or recording limit reached".into()));
            return;
        }
        match demand.try_recv() {
            Ok(()) => {
                if audio.send(Audio::Partial(mic.drain_samples())).is_err() {
                    return;
                }
            }
            Err(mpsc::TryRecvError::Empty) => {}
            Err(mpsc::TryRecvError::Disconnected) => return,
        }
    }
}

fn record(server: &Server, prefs: &DictationSettings, audio: Receiver<Audio>, demand: mpsc::Sender<()>, emit: &mut dyn FnMut(Heard)) -> Result<(), String> {
    // A denied microphone must not trigger a first-use model download.
    match audio.recv() {
        Ok(Audio::Ready) => {}
        Ok(Audio::Failed(error)) => return Err(error),
        Err(_) => return Ok(()),
        _ => return Err("Unexpected microphone startup response".into()),
    }
    block_on_fast(server.prepare_dictation()).map_err(|e| e.to_string())?;
    emit(Heard::Ready);
    let id = session_id();
    let result = loop {
        let _ = demand.send(());
        let (pcm, cleanup) = match audio.recv() {
            Ok(Audio::Ready) => continue,
            Ok(Audio::Partial(samples)) if samples.is_empty() => continue,
            Ok(Audio::Partial(samples)) => (samples, None),
            Ok(Audio::Final { samples, cleanup, commands }) => {
                if !matches!(commands.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                    break Ok(());
                }
                (samples, Some((cleanup, commands)))
            }
            Ok(Audio::Failed(error)) => break Err(error),
            Err(_) => break Ok(()),
        };
        let data = match block_on_fast(server.transcribe_dictation(&id, pcm, &prefs.language, cleanup.is_some())) {
            Ok(data) => data,
            Err(error) => break Err(error.to_string()),
        };
        let Some(text) = data["text"].as_str() else { break Err("Invalid dictation response".into()) };
        if let Some((requested, commands)) = cleanup {
            if !matches!(commands.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                return Ok(());
            }
            if text.trim().is_empty() {
                return Err("No speech detected".into());
            }
            let words = if prefs.cleanup && (requested || !prefs.button) {
                emit(Heard::Partial { stable: text.into(), tentative: String::new() });
                clean(server, prefs, text).unwrap_or_else(|| text.to_owned())
            } else {
                text.to_owned()
            };
            emit(Heard::Words(words));
            return Ok(());
        }
        let stable = data["committed"].as_str().filter(|s| text.starts_with(*s)).unwrap_or("");
        emit(Heard::Partial { stable: stable.into(), tentative: text[stable.len()..].into() });
    };
    drop(demand);
    let _ = block_on_fast(server.write("POST", "/api/experimental/dictation/cancel", Some(json!({ "session": id }))));
    result
}

fn clean(server: &Server, prefs: &DictationSettings, text: &str) -> Option<String> {
    let mut body = json!({ "text": text });
    if let Some((provider, id)) = prefs.model.split_once('/') {
        body["model"] = json!({ "providerID": provider, "id": id });
        if !prefs.variant.is_empty() {
            body["model"]["variant"] = Value::String(prefs.variant.clone());
        }
    }
    if !prefs.instructions.trim().is_empty() {
        body["instructions"] = json!(prefs.instructions);
    }
    let reply = block_on_fast(server.write("POST", "/api/experimental/dictation/cleanup", Some(body))).ok()?;
    reply["data"]["text"].as_str().filter(|s| !s.trim().is_empty()).map(str::to_owned)
}
