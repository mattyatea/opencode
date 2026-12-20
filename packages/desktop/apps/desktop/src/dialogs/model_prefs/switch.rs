//! The current provider must finish the summary before the picker commits its edits.
use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::{CompactionStatus, Message, ModelRef};
use opencode_kit::servers::ServerKey;
use opencode_pickers::{ModelPick, same_model};
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::kit;
use opencode_ui::widgets::{BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Cx, El, Key, Tx, col, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};

use crate::jobs::Apply;
use crate::servers::runtime::active;
use crate::{App, Route};

static SWITCH: Slot<State> = Slot::new();

struct Choice {
    server: ServerKey,
    session: String,
    pick: ModelPick,
}

#[derive(Default)]
enum State {
    #[default]
    Closed,
    Asking(Box<Choice>, String),
    Submitting(Box<Choice>, String),
    Waiting(Box<Choice>, String),
}

enum Event {
    Ask(Box<Choice>),
    Direct,
    Compact(String),
    Admitted(String, Result<String, String>),
    Finished(Result<(), String>),
    Dismiss,
}

enum Effect {
    None,
    Submit(String, String, ModelRef),
    Commit(Box<Choice>),
}

impl State {
    fn choice(&self) -> Option<&Choice> {
        match self {
            Self::Closed => None,
            Self::Asking(c, _) | Self::Submitting(c, _) | Self::Waiting(c, _) => Some(c),
        }
    }

    fn step(&mut self, event: Event) -> Effect {
        *self = match (std::mem::take(self), event) {
            (_, Event::Ask(c)) => Self::Asking(c, String::new()),
            (_, Event::Dismiss) => Self::Closed,
            (Self::Asking(c, _), Event::Direct) | (Self::Waiting(c, _), Event::Finished(Ok(()))) => {
                return Effect::Commit(c);
            }
            (Self::Asking(c, _), Event::Compact(id)) => {
                let effect = Effect::Submit(c.session.clone(), id.clone(), c.pick.selected.model.clone());
                *self = Self::Submitting(c, id);
                return effect;
            }
            (Self::Submitting(c, id), Event::Admitted(request, result)) if id == request => match result {
                Ok(actual) => Self::Waiting(c, actual),
                Err(error) => Self::Asking(c, error),
            },
            (Self::Waiting(c, _) | Self::Submitting(c, _), Event::Finished(Err(error))) => Self::Asking(c, error),
            (state, _) => state,
        };
        Effect::None
    }
}

fn current(s: &App, c: &Choice) -> bool {
    active(s) == &c.server && matches!(&*s.route, Route::Session { id, server } if id == &c.session && server == &c.server)
}

pub(super) fn register(b: &mut KernelBuilder<App>) {
    b.register_slot(&SWITCH);
    b.register_overlay(
        OverlayRegistration::<App>::new("dialog.model_switch")
            .with_is_open(|s| s.kernel.slots.get(&SWITCH).choice().is_some_and(|c| current(s, c)))
            .with_render(crate::overlays::layer::ACTION_DIALOG, view)
            .with_key(|s, ev, _| {
                if ev.key != Key::Escape || s.kernel.slots.get(&SWITCH).choice().is_none() {
                    return false;
                }
                dispatch(s, Event::Dismiss);
                true
            })
            .with_dismiss(dismiss),
    );
    b.schedule(crate::tick::stage::INGEST_LOCAL, "model_switch.poll", |s, _, _| {
        if s.kernel.slots.untracked(&SWITCH).choice().is_some_and(|c| !current(s, c)) {
            dispatch(s, Event::Dismiss);
            return true;
        }
        false
    });
}

pub(crate) fn choose(s: &mut App, pick: ModelPick) {
    if s.live()
        && let Route::Session { id, .. } = &*s.route
        && let Some(previous) = s.session(id).and_then(|info| info.model.as_deref())
        && !previous.provider.is_empty()
        && previous.provider != pick.selected.model.provider
        && s.transcripts.get(id).is_some_and(|t| t.messages.iter().any(|m| match m {
            Message::User { .. } | Message::Assistant(_) => true,
            Message::Compaction(c) => c.status == CompactionStatus::Completed,
            _ => false,
        }))
    {
        let choice = Choice { server: active(s).clone(), session: id.clone(), pick };
        dispatch(s, Event::Ask(Box::new(choice)));
        return;
    }
    pick.commit(s);
}

fn dismiss(s: &mut App, _: &mut Tx) {
    dispatch(s, Event::Dismiss);
}

fn dispatch(s: &mut App, event: Event) {
    match s.kernel.slots.get_mut(&SWITCH).step(event) {
        Effect::None => {}
        Effect::Commit(c) => {
            if current(s, &c) {
                c.pick.commit(s);
            }
        }
        Effect::Submit(session, id, model) => {
            // Ordinary /compact first switches the model. This request deliberately leaves
            // the session model alone and lets the server switch it after successful compaction.
            s.job_async(move |srv| async move {
                let mut target = json!({ "providerID": model.provider, "id": model.id });
                if !model.variant.is_empty() && model.variant != "default" {
                    target["variant"] = json!(model.variant);
                }
                let body = json!({ "id": id, "experimental": { "switchModel": target } });
                let result = srv.write("POST", &format!("/api/session/{session}/compact"), Some(body)).await
                    .map_err(|e| e.to_string())
                    .and_then(|v| {
                        let item = &v["data"];
                        let actual = ModelRef::parse(&item["payload"]["experimental"]["switchModel"]);
                        item["id"].as_str().filter(|_| same_model(&actual, &model))
                            .map(str::to_owned).ok_or_else(|| t!("dialog.model.switch.pending").to_owned())
                    });
                Box::new(move |s: &mut App, _: &mut Tx| {
                    dispatch(s, Event::Admitted(id, result));
                    // A fast completion may have reached the transcript before the POST reply.
                    settle(s);
                }) as Apply
            });
        }
    }
}

pub(crate) fn on_event(s: &mut App, session: &str, ty: &str, data: &Value) {
    let (State::Waiting(c, id) | State::Submitting(c, id)) = s.kernel.slots.untracked(&SWITCH) else { return };
    if c.session != session || active(s) != &c.server { return; }
    match ty {
        "session.compaction.ended" | "session.compaction.failed" => settle(s),
        "session.inbox.cancelled" if data["inboxID"].as_str() == Some(id.as_str()) => {
            dispatch(s, Event::Finished(Err(t!("dialog.model.switch.cancelled").to_owned())));
        }
        "session.deleted" => dispatch(s, Event::Dismiss),
        _ => {}
    }
}

pub(crate) fn settle(s: &mut App) {
    let State::Waiting(c, id) = s.kernel.slots.untracked(&SWITCH) else { return };
    if !current(s, c) { return; }
    let Some(Message::Compaction(summary)) = s.transcripts.get(&c.session)
        .and_then(|t| t.messages.iter().rev().find(|m| m.id() == id)) else { return };
    let result = match summary.status {
        CompactionStatus::Running => return,
        CompactionStatus::Completed => Ok(()),
        CompactionStatus::Failed => Err(summary.error.as_ref().map(|e| e.1.clone())
            .unwrap_or_else(|| t!("common.requestFailed").to_owned())),
    };
    dispatch(s, Event::Finished(result));
}

fn view(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let state = s.kernel.slots.get(&SWITCH);
    if !state.choice().is_some_and(|c| current(s, c)) { return vec![]; }
    let busy = !matches!(state, State::Asking(..));
    let p = &crate::palette::pal(s.dark(cx));
    let k = &kit(p);
    let title = t!("dialog.model.switch.title");
    let mut body = col().padding(16.0).gap(12.0).w_full()
        .child(text(title).font(TITLE).color(p.text).wrap().w_full())
        .child(text(t!("dialog.model.switch.description")).font(BODY).color(p.muted).wrap().w_full());
    if let State::Asking(_, error) = state && !error.is_empty() {
        body = body.child(text(error.clone()).font(BODY).color(p.text).wrap_anywhere().max_lines(3).w_full());
    }
    let direct = button(t!("dialog.model.switch.direct"), ButtonVariant::Neutral)
        .disabled(busy).on_press(|s: &mut App, _: &mut Tx| dispatch(s, Event::Direct)).build(k);
    let label = if busy { t!("dialog.model.switch.compacting") } else { t!("dialog.model.switch.compact") };
    let compact = button(label, ButtonVariant::Contrast).disabled(busy)
        .on_press(|s: &mut App, _: &mut Tx| dispatch(s, Event::Compact(opencode_kit::client::message_id()))).build(k);
    let close = if busy { t!("common.close") } else { t!("common.cancel") };
    let cancel = button(close, ButtonVariant::Neutral).on_press(dismiss).build(k).key("model-switch-close").autofocus();
    let card = dialog_card(p, DialogKind::Form).role("dialog").label(title).modal_tx(true, dismiss)
        .child(body.child(direct).child(compact).child(cancel));
    sized_modal("model-switch", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()), card)
}
