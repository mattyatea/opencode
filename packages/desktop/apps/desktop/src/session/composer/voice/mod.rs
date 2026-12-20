//! The main session is captured once. Only the server's `viewing` hint follows navigation.
mod bridge;

use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, OnceLock};

use opencode_i18n::t;
use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::Pal;
use rune::{El, Icon, Tx, icon};

use crate::App;

pub struct VoiceFeature;
static CALL: Slot<Call> = Slot::new();

#[derive(Default)]
enum Call {
    #[default]
    Idle,
    Running {
        server: ServerKey,
        viewed: String,
        control: Control,
        events: Receiver<Event>,
    },
}

struct Control {
    view: SyncSender<String>,
    socket: Arc<OnceLock<TcpStream>>,
}

impl Drop for Control {
    fn drop(&mut self) {
        // Release the browser's microphone immediately even during a blocking server request.
        if let Some(socket) = self.socket.get() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

enum Event {
    Open(String),
    End(Result<(), String>),
}

impl VoiceFeature {
    fn step(s: &mut App, tx: &mut Tx) -> bool {
        let Call::Running {
            server,
            viewed,
            control,
            events,
        } = s.kernel.slots.untracked(&CALL)
        else {
            return false;
        };
        match events.try_recv() {
            Ok(Event::Open(id)) => {
                let server = server.clone();
                crate::servers::runtime::with_server(s, &server, |s| s.open(&id, tx));
                true
            }
            Ok(Event::End(result)) => {
                *s.kernel.slots.get_mut(&CALL) = Call::Idle;
                if let Err(error) = result {
                    crate::status_toast::fail(s, t!("voice.panel"), &error);
                }
                true
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                *s.kernel.slots.get_mut(&CALL) = Call::Idle;
                true
            }
            Err(mpsc::TryRecvError::Empty) => {
                if server == crate::servers::runtime::active(s)
                    && let Some(id) = s.active_session_id()
                    && id != viewed
                    && control.view.try_send(id.to_owned()).is_ok()
                {
                    let id = id.to_owned();
                    if let Call::Running { viewed, .. } = s.kernel.slots.get_mut(&CALL) {
                        *viewed = id;
                    }
                }
                false
            }
        }
    }
}

impl Feature<App> for VoiceFeature {
    fn id(&self) -> &'static str {
        "feature.voice"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&CALL);
        builder
            .schedule(
                crate::tick::stage::INGEST_SERVERS,
                "voice.poll",
                |s, _, tx| Self::step(s, tx),
            )
            .after("project_switcher.poll");
    }
}

const WAVE: Icon = Icon {
    name: "voice-wave",
    view: 16.0,
    body: r#"<path d="M2 6v4M5 3v10M8 1v14M11 4v8M14 6v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};

pub(crate) fn button(s: &App, p: &Pal) -> Option<El> {
    let running = matches!(s.kernel.slots.get(&CALL), Call::Running { .. });
    if !running {
        s.live_server_ref()?;
        s.active_session_id()?;
    }
    let (label, glyph) = if running {
        (t!("voice.end"), &rune_theme_opencode::icons::STOP)
    } else {
        (t!("voice.call"), &WAVE)
    };
    Some(
        opencode_ui::widgets::submit_button(p, true)
            .label_static(label)
            .help(label)
            .child(icon(glyph, 16.0).color(p.q.submit_text))
            .on_press(|s: &mut App, tx: &mut Tx| {
                if matches!(s.kernel.slots.get(&CALL), Call::Running { .. }) {
                    // Dropping the control sender also cancels the worker on window close.
                    *s.kernel.slots.get_mut(&CALL) = Call::Idle;
                    return;
                }
                if let Err(error) = start(s, tx) {
                    crate::status_toast::fail(s, t!("voice.panel"), &error.to_string());
                }
            }),
    )
}

fn start(s: &mut App, tx: &mut Tx) -> std::io::Result<()> {
    let (Some(server), Some(main)) = (s.live_server_cloned(), s.panel_session_id()) else {
        return Ok(());
    };
    let main = main.to_owned();
    let directory = s.composer_directory();
    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(|e| std::io::Error::other(e.to_string()))?;
    let secret = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes);
    let url = format!("http://{}/#{secret}", listener.local_addr()?);
    let (view, commands) = mpsc::sync_channel(1);
    let socket = Arc::new(OnceLock::new());
    let (out, events) = mpsc::sync_channel(16);
    let wake = s.launch.inbox_wake.clone().or_else(|| (*s.waker).clone());
    let call = Call::Running {
        server: crate::servers::runtime::active(s).clone(),
        viewed: main.clone(),
        control: Control {
            view,
            socket: socket.clone(),
        },
        events,
    };
    std::thread::Builder::new()
        .name("voice-call".into())
        .spawn(move || {
            let notify = |event| {
                if out.send(event).is_ok()
                    && let Some(wake) = &wake
                {
                    wake();
                }
            };
            let host = bridge::Host {
                server,
                main,
                directory,
                commands,
                socket: &socket,
                notify: &notify,
            };
            let result = bridge::run(listener, &secret, &host);
            notify(Event::End(result.map_err(|e| e.to_string())));
        })?;
    if !crate::open_in::open_external(tx, &url) {
        return Err(std::io::Error::other(
            t!("voice.failure.connection").to_owned(),
        ));
    }
    *s.kernel.slots.get_mut(&CALL) = call;
    Ok(())
}
