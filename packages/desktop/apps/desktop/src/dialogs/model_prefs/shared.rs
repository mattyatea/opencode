//! One serialized request stream per preference (`runtime/server/shared-preference.ts`).
//! These stores belong to the window's primary server, independent of session checkouts.
use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::async_task::spawn_async;
use rune::Tx;
use serde_json::{Value, json};

use super::{ModelPrefs, ensure_loaded, write};
use crate::App;
use crate::servers::runtime;
use crate::settings::{self, stored::portable};

static SHARED: Slot<Shared> = Slot::new_untracked_mut();

#[derive(Clone, Copy)]
enum Key { Model, Settings, Language }

impl Key {
    const ALL: [Self; 3] = [Self::Model, Self::Settings, Self::Language];

    fn name(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Settings => "settings",
            Self::Language => "language",
        }
    }

    fn revision(self, s: &App) -> u64 {
        match self {
            Self::Model => s.composer_ext.pickers.prefs.revision(),
            Self::Settings | Self::Language => portable::revision(),
        }
    }

    fn snapshot(self, s: &App) -> Value {
        match self {
            Self::Model => s.composer_ext.pickers.prefs.to_json(),
            Self::Settings => portable::snapshot(&crate::appearance::load_cached_settings()),
            Self::Language => portable::language(&crate::appearance::load_cached_settings()),
        }
    }

    fn initial(self) -> Value {
        match self {
            Self::Model => ModelPrefs::default().to_json(),
            Self::Settings => portable::snapshot(&settings::Settings::default()),
            Self::Language => json!({ "locale": opencode_i18n::detect() }),
        }
    }

    fn adopt(self, s: &mut App, remote: &Value, tx: &mut Tx) {
        let next = match self {
            Self::Model => {
                let prefs = ModelPrefs::from_json(remote, Some(write));
                if prefs.to_json() != self.snapshot(s) {
                    write(remote.to_string());
                    s.composer_ext.pickers.prefs = prefs;
                    s.composer_ext.pickers.clear_items_cache();
                }
                return;
            }
            Self::Settings => portable::adopt(remote),
            Self::Language => {
                let Some(next) = portable::adopt_language(remote) else { return };
                next
            }
        };
        if *s.settings == next { return; }
        let prev = std::mem::replace(&mut *s.settings, next);
        s.apply_settings_diff(&prev, tx);
        if !s.window.id.is_empty() {
            crate::windows::sync_settings(&s.window.id, &s.settings);
        }
    }
}

#[derive(Default)]
struct Shared {
    generation: Option<u64>,
    bootstrap: Bootstrap,
    docs: [Document; 3],
}

#[derive(Default, Clone, Copy)]
enum Bootstrap {
    #[default]
    EditsOnly,
    LocalProfile,
}

#[derive(Default)]
struct Document {
    state: State,
    revision: u64,
    // Keep the raw server document apart from Rune's normalized local representation.
    remote: Value,
    baseline: Value,
}

#[derive(Default)]
enum State {
    #[default]
    New,
    Reading(FollowUp),
    Writing { sent: Value, local: Value, follow: FollowUp },
    Synced,
    Failed,
}

#[derive(Clone, Copy)]
enum FollowUp { None, Refresh }

enum Event { Edited, Refresh, Read(Option<Value>), Written(bool) }
enum Effect { None, Get, Put(Value), Adopt }

impl Document {
    fn step(&mut self, event: Event, local: Value, key: Key, bootstrap: Bootstrap) -> Effect {
        match (&mut self.state, event) {
            (State::New, _) => {
                self.baseline = local;
                self.read()
            }
            (State::Reading(follow) | State::Writing { follow, .. }, Event::Refresh) => {
                *follow = FollowUp::Refresh;
                Effect::None
            }
            (State::Reading(FollowUp::Refresh), Event::Read(_)) => self.read(),
            (State::Reading(_), Event::Read(Some(remote))) if remote.is_object() || remote.is_null() => {
                self.remote = remote;
                if local != self.baseline
                    || (self.remote.is_null() && matches!(bootstrap, Bootstrap::LocalProfile) && local != key.initial())
                {
                    return self.send(local, bootstrap);
                }
                self.state = State::Synced;
                if self.remote.is_object() { Effect::Adopt } else { Effect::None }
            }
            (State::Reading(_), Event::Read(_)) => {
                self.state = State::Failed;
                Effect::None
            }
            (State::Writing { sent, local: saved, follow }, Event::Written(ok)) => {
                let refresh = matches!(follow, FollowUp::Refresh);
                if ok {
                    self.remote = sent.take();
                    self.baseline = saved.take();
                }
                if refresh { return self.read(); }
                if ok && local != self.baseline { return self.send(local, bootstrap); }
                self.state = if ok { State::Synced } else { State::Failed };
                Effect::None
            }
            (State::Failed, _) | (State::Synced, Event::Refresh) => self.read(),
            (State::Synced, Event::Edited) if local != self.baseline => self.send(local, bootstrap),
            _ => Effect::None,
        }
    }

    fn read(&mut self) -> Effect {
        self.state = State::Reading(FollowUp::None);
        Effect::Get
    }

    fn send(&mut self, local: Value, bootstrap: Bootstrap) -> Effect {
        let mut sent = self.remote.clone();
        if sent.is_null() && matches!(bootstrap, Bootstrap::LocalProfile) {
            sent.clone_from(&local);
        } else {
            patch(&mut sent, &self.baseline, &local);
        }
        if sent == self.remote {
            self.baseline = local;
            self.state = State::Synced;
            return Effect::None;
        }
        self.state = State::Writing { sent: sent.clone(), local, follow: FollowUp::None };
        Effect::Put(sent)
    }
}

/// Only edit fields changed here. This retains unknown settings, including nested fields,
/// and lets removal of a keybinding or a remembered speed propagate.
fn patch(target: &mut Value, before: &Value, after: &Value) {
    if before == after { return; }
    let (Some(old), Some(new)) = (before.as_object(), after.as_object()) else {
        target.clone_from(after);
        return;
    };
    if !target.is_object() { *target = json!({}); }
    if let Some(map) = target.as_object_mut() {
        for key in old.keys().filter(|k| !new.contains_key(*k)) { map.remove(key); }
        for (key, value) in new {
            if old.get(key) != Some(value) {
                patch(map.entry(key.clone()).or_insert(Value::Null), &before[key], value);
            }
        }
    }
}

pub(super) fn register(b: &mut KernelBuilder<App>) {
    b.register_slot(&SHARED);
    b.schedule(crate::tick::stage::INGEST_LOCAL, "model_preferences.poll", |s, _, _| {
        if !s.persists() || !s.can_write() { return false; }
        let generation = runtime::sidecar_stamp();
        if s.kernel.slots.untracked(&SHARED).generation != Some(generation) {
            let Some(server) = runtime::own_server() else { return false };
            ensure_loaded(s);
            // Never copy an existing profile to a replacement server, even another loopback URL.
            let bootstrap = if s.kernel.slots.untracked(&SHARED).generation.is_none() && server.is_local() {
                Bootstrap::LocalProfile
            } else {
                Bootstrap::EditsOnly
            };
            *s.kernel.slots.get_mut(&SHARED) = Shared { generation: Some(generation), bootstrap, ..Shared::default() };
            refresh(s);
            return false;
        }
        for key in Key::ALL {
            if s.kernel.slots.untracked(&SHARED).docs[key as usize].revision != key.revision(s) {
                dispatch(s, key, Event::Edited, None);
            }
        }
        false
    });
}

pub(crate) fn refresh(s: &mut App) {
    for key in Key::ALL { dispatch(s, key, Event::Refresh, None); }
}

pub(crate) fn updated(s: &mut App, name: &str) {
    if runtime::active(s).is_sidecar() && let Some(key) = Key::ALL.into_iter().find(|k| k.name() == name) {
        dispatch(s, key, Event::Refresh, None);
    }
}

fn dispatch(s: &mut App, key: Key, event: Event, tx: Option<&mut Tx>) {
    let generation = runtime::sidecar_stamp();
    if s.kernel.slots.untracked(&SHARED).generation != Some(generation) { return; }
    let Some(server) = runtime::own_server() else { return };
    let local = key.snapshot(s);
    let revision = key.revision(s);
    let shared = s.kernel.slots.get_or_default_mut_untracked(&SHARED);
    let doc = &mut shared.docs[key as usize];
    doc.revision = revision;
    match doc.step(event, local, key, shared.bootstrap) {
        Effect::None => {}
        Effect::Adopt => {
            let remote = doc.remote.take();
            key.adopt(s, &remote, tx.expect("only a GET completion adopts preferences"));
            let baseline = key.snapshot(s);
            let revision = key.revision(s);
            let doc = &mut s.kernel.slots.get_mut(&SHARED).docs[key as usize];
            doc.remote = remote;
            doc.baseline = baseline;
            doc.revision = revision;
        }
        request => {
            // Use the window queue: a session checkout can park its server job queue.
            let deliver = s.deliverer();
            let result = spawn_async("shared-preference", async move {
                let path = format!("/api/experimental/preference/{}", key.name());
                let event = match request {
                    Effect::Get => Event::Read(server.get(&path).await.ok().and_then(|mut v| v.get_mut("data").map(Value::take))),
                    Effect::Put(value) => Event::Written(server.write("PUT", &path, Some(json!({ "value": value }))).await.is_ok()),
                    _ => unreachable!(),
                };
                deliver(Box::new(move |s, tx| {
                    if generation == runtime::sidecar_stamp() {
                        dispatch(s, key, event, Some(tx));
                    }
                }));
            });
            if result.is_err() {
                s.kernel.slots.get_mut(&SHARED).docs[key as usize].state = State::Failed;
            }
        }
    }
}
