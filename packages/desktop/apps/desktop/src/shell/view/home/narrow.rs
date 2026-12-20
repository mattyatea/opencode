//! Narrow Home's session list (`home/sessions/view.tsx` mobile rule, c5f260b4b7): below Desktop's
//! `md` breakpoint the sessions are grouped by project under collapsible headers instead of by day,
//! with each row showing only its title inside its project's group.

use opencode_kernel::Slot;
use rustc_hash::FxHashMap;

use super::list::{Fold, Group, HomeStatusSnap};
use super::*;

/// A project group's fold; groups start open, as Desktop's `<details open>` does.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FoldState {
    Open,
    Shut,
}

impl FoldState {
    fn toggled(self) -> Self {
        match self {
            Self::Open => Self::Shut,
            Self::Shut => Self::Open,
        }
    }
}

pub(crate) static NARROW_FOLDS: Slot<ProjectFolds> = Slot::new();

/// The narrow Home project groups folded shut, by project directory; per window and not persisted.
#[derive(Default)]
pub(crate) struct ProjectFolds {
    states: FxHashMap<String, FoldState>,
}

impl ProjectFolds {
    fn state(&self, key: &str) -> FoldState {
        self.states.get(key).copied().unwrap_or(FoldState::Open)
    }

    fn toggle(&mut self, key: &str) {
        let next = self.state(key).toggled();
        if next == FoldState::Open {
            self.states.remove(key);
        } else {
            self.states.insert(key.to_owned(), next);
        }
    }
}

fn toggle(s: &mut App, key: &str, tx: &mut Tx) {
    s.kernel.slots.get_mut(&NARROW_FOLDS).toggle(key);
    tx.instant();
}

struct ProjectGroup<'a> {
    /// The project's directory, or a projectless session's directory.
    key: String,
    name: String,
    rows: Vec<&'a SessionInfo>,
    folds: Vec<Fold<'a>>,
}

impl ProjectGroup<'_> {
    fn shown_ids(&self, open: bool) -> impl Iterator<Item = &str> {
        let folded = self.folds.iter().filter(move |_| open).flat_map(|f| f.sessions.iter());
        self.rows.iter().chain(folded).map(|s| s.id.as_str())
    }
}

fn project_index<'a>(
    s: &App,
    ses: &'a SessionInfo,
    groups: &mut Vec<ProjectGroup<'a>>,
    at: &mut FxHashMap<String, usize>,
) -> usize {
    let project = s.project_for_session(ses);
    let key = project.map_or(ses.directory.as_str(), |p| p.directory.as_str());
    if let Some(&index) = at.get(key) {
        return index;
    }
    let name = super::row::project_or_dir_cow(project, &ses.directory).into_owned();
    let index = groups.len();
    groups.push(ProjectGroup { key: key.to_owned(), name, rows: Vec::new(), folds: Vec::new() });
    at.insert(key.to_owned(), index);
    index
}

/// Flattens Home's day groups into project groups in first-seen order: each project's rows in
/// their list order, then its automation folds (`Flow`) combined across the day groups.
fn project_groups<'a>(s: &App, groups: &[Group<'a>], snap: &HomeStatusSnap<'_>) -> Vec<ProjectGroup<'a>> {
    let mut out: Vec<ProjectGroup<'a>> = Vec::new();
    let mut at: FxHashMap<String, usize> = FxHashMap::default();
    for group in groups {
        for &ses in &group.rows {
            let index = project_index(s, ses, &mut out, &mut at);
            out[index].rows.push(ses);
        }
        for fold in &group.folds {
            for &ses in &fold.sessions {
                let index = project_index(s, ses, &mut out, &mut at);
                let target = &mut out[index];
                let position = match target.folds.iter().position(|f| f.name == fold.name) {
                    Some(i) => i,
                    None => {
                        target.folds.push(Fold { name: fold.name, sessions: Vec::new(), running: 0, total: 0 });
                        target.folds.len() - 1
                    }
                };
                let dest = &mut target.folds[position];
                dest.running += usize::from(snap.marks(ses.id.as_str()).busy);
                dest.total += 1;
                dest.sessions.push(ses);
            }
        }
    }
    for group in &mut out {
        for fold in &mut group.folds {
            fold.sessions.truncate(crate::home_search::HOME_SESSION_LIMIT);
        }
    }
    out
}

/// The narrow session list under its already-built `groups` scroller: one collapsible section per
/// project (folder, name, chevron turning down while open), its 40 pt rows indented 20 inline-start.
pub(super) fn projects<'a>(
    s: &App,
    p: &Pal,
    mut list: El,
    groups: &[Group<'a>],
    automations_open: bool,
    snap: &HomeStatusSnap<'_>,
    labels_w: f32,
) -> El {
    let projects = project_groups(s, groups, snap);
    let folds = s.kernel.slots.get(&NARROW_FOLDS);
    let visible = || projects.iter()
        .filter(|g| folds.state(&g.key) == FoldState::Open)
        .flat_map(|g| g.shown_ids(automations_open));
    let (nav_ids, nav_ids_ver) = super::row::cached_nav_ids_where(
        visible().count(),
        |cached| visible().eq(cached.iter().map(String::as_str)),
        |owned| owned.extend(visible().map(str::to_owned)),
    );
    let rtl = opencode_i18n::direction() == opencode_i18n::Direction::Rtl;
    let mut row_idx = 0usize;
    let mut li_buf = [0u8; 96];
    let mut row_of = |ses: &SessionInfo, mb: f32| {
        let index = row_idx;
        row_idx += 1;
        let li_key_cow = super::row::stack_prefixed_key(b"li-", &ses.id, &mut li_buf);
        let li_key: &str = &li_key_cow;
        col().key(li_key).role("listitem").w_full().child(super::row::list_row(
            s,
            p,
            ses,
            snap,
            &nav_ids,
            nav_ids_ver,
            index,
            false,
            labels_w,
            Tier::Narrow,
            mb,
        ))
    };
    let (mut first_stop, mut last_stop): (Option<super::row::StopRef<'_>>, Option<super::row::StopRef<'_>>) = (None, None);
    let mut note_stop = |stop| {
        if first_stop.is_none() {
            first_stop = Some(stop);
        }
        last_stop = Some(stop);
    };
    for group in &projects {
        let open = folds.state(&group.key) == FoldState::Open;
        let head = row()
            .key(["hp-head-", group.key.as_str()].concat())
            .role("button")
            .label(group.name.clone())
            .expanded(open)
            .focusable(true)
            .w_full()
            .h(44.0)
            .px(6.0)
            .gap(8.0)
            .center_y()
            .radius(6.0)
            .focus_inset(p)
            .hover(p.hover)
            .press(p.pressed)
            .on_press({
                let key = group.key.clone();
                move |s: &mut App, tx: &mut Tx| toggle(s, &key, tx)
            })
            .child(icon(&ic::FOLDER, 16.0).key("folder").color(p.text))
            .child(
                text(group.name.clone())
                    .key("name")
                    .font(super::HOME_MED)
                    .color(p.text)
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .truncate()
                    .dir(rune::Direction::Auto),
            )
            .child(
                icon(&ic::CHEVRON_DOWN, 16.0)
                    .key("chevron")
                    .color(p.text)
                    .icon_rotation(if open { 0.0 } else { -std::f32::consts::FRAC_PI_2 })
                    .mirror_in_rtl()
                    .motion(Spring::NONE),
            );
        let mut item = col().key(["hp-group-", group.key.as_str()].concat()).role("listitem").w_full().mb(16.0).child(head);
        if open {
            let mut body = col().key(["hp-body-", group.key.as_str()].concat()).w_full().role("list");
            body = if rtl { body.pr(20.0) } else { body.pl(20.0) };
            for ses in &group.rows {
                note_stop(super::row::StopRef::Row(ses.id.as_str()));
                body = body.child(row_of(ses, 1.0));
            }
            for f in &group.folds {
                note_stop(super::row::StopRef::Fold(&group.key, f.name));
                let folded = if automations_open {
                    f.sessions
                        .iter()
                        .map(|ses| {
                            note_stop(super::row::StopRef::Row(ses.id.as_str()));
                            row_of(ses, 0.0)
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                body = body.child(super::fold::view(p, &group.key, f, automations_open, folded, Tier::Narrow).role("listitem").mb(1.0));
            }
            item = item.child(body);
        }
        list = list.child(item);
    }
    if let (Some(first), Some(last)) = (first_stop, last_stop) {
        let (first, last) = (first.into_key(), last.into_key());
        list = list
            .on_key(move |s: &mut App, ev, tx: &mut Tx| super::handle_groups_key(s, ev, tx, &first, &last));
    }
    list
}
