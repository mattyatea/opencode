//! One command channel per recording; both providers feed the same editor and send machine.
use std::sync::mpsc::{self, Receiver, Sender};

use hex_client::{Cmd, Heard};
use rune::machine::Attempt;

use crate::machine::{Event, step};
use crate::{Backend, DictationHost, resolve_backend};

pub enum MlxCommand {
    Stop { cleanup: bool },
    Cancel,
}

pub type MlxWorker = Box<dyn FnOnce(Receiver<MlxCommand>, &mut dyn FnMut(Heard)) + Send>;

pub(crate) enum Control {
    Hex(Sender<Cmd>),
    Mlx(Sender<MlxCommand>),
}

impl Control {
    pub(crate) fn stop(&self, cleanup: bool) {
        match self {
            Self::Hex(tx) => { let _ = tx.send(Cmd::Stop); }
            Self::Mlx(tx) => { let _ = tx.send(MlxCommand::Stop { cleanup }); }
        }
    }

    pub(crate) fn cancel(self) {
        match self {
            Self::Hex(tx) => { let _ = tx.send(Cmd::Cancel); }
            Self::Mlx(tx) => { let _ = tx.send(MlxCommand::Cancel); }
        }
    }
}

pub(super) fn start(host: &mut dyn DictationHost, attempt: Attempt) {
    let d = host.dictation();
    let heard = d.heard.clone();
    let waker = d.waker.clone();
    let wakes = waker.get().is_some();
    let mut emit = move |h| {
        heard.lock().unwrap_or_else(|e| e.into_inner()).push((attempt, h));
        if let Some(wake) = waker.get() {
            wake();
        }
    };
    let cmd = match resolve_backend(host) {
        Backend::Fake => return,
        Backend::Hex { file, support } => {
            let (file, support) = (file.clone(), support.clone());
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || hex_client::dictate(&file, &support, "OpenCode", &rx, &mut emit));
            Control::Hex(tx)
        }
        Backend::Mlx => {
            let worker = host.mlx_worker();
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || worker(rx, &mut emit));
            Control::Mlx(tx)
        }
    };
    step(host.dictation_mut(), Event::ThreadStarted { attempt, cmd, wakes });
}
