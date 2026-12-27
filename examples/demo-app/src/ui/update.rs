//! Check, download, install: each a step of its own, with what Shipmap said.

use super::{engine, note, sections, FILL};
use crate::build_info;
use crate::engine::{Engine, Offer, Phase};
use lurq::app::component::Component;
use lurq::app::ctx::Ctx;
use lurq::components::Row;
use lurq::node::Element;
use lurq::ui::{Alert, AlertVariant, Button, ButtonVariant, DataList};

pub struct UpdatePage {
    engine: Engine,
}

impl Component for UpdatePage {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        Self {
            engine: engine(ctx),
        }
    }

    fn render(&self, ctx: &mut Ctx) -> impl Into<Element> {
        let phase = self.engine.phase.get();
        let step = |label: &str, id: &str, next: bool| {
            Button::new(label).id(id).variant(if next {
                ButtonVariant::Primary
            } else {
                ButtonVariant::Outline
            })
        };
        let available = matches!(phase, Phase::Available(_));
        let ready = matches!(phase, Phase::Ready { .. });
        let configured = !matches!(phase, Phase::NotConfigured { .. });

        let buttons = Row::new()
            .width(FILL)
            .wrap()
            .spacing(8.0)
            .child(
                step("Check for updates", "check", !available && !ready)
                    .disabled(phase.is_busy() || !configured)
                    .loading(phase == Phase::Checking)
                    .on_click({
                        let engine = self.engine.clone();
                        move |_| engine.check()
                    }),
            )
            .child(
                step("Download", "download", available)
                    .disabled(!available)
                    .loading(matches!(phase, Phase::Downloading(_)))
                    .on_click({
                        let engine = self.engine.clone();
                        move |_| engine.download()
                    }),
            )
            .child(
                step("Install and restart", "install", ready)
                    .disabled(!ready)
                    .loading(matches!(phase, Phase::Installing(_)))
                    .on_click({
                        let engine = self.engine.clone();
                        let window = ctx.window();
                        move |_| engine.install(window.clone())
                    }),
            );

        let mut page = sections().child(status(&phase).id("status")).child(buttons);
        if let Some(details) = details(&phase) {
            page = page.child(details);
        }
        if ready {
            page = page
                .child(note(
                    "Drill: change a byte of the downloaded file, then press Install. \
                     The updater must refuse it.",
                ))
                .child(
                    Row::new().child(
                        Button::new("Damage the downloaded file")
                            .id("damage")
                            .variant(ButtonVariant::Destructive)
                            .on_click({
                                let engine = self.engine.clone();
                                move |_| engine.damage_download()
                            }),
                    ),
                );
        }
        page
    }
}

/// The update there is, in full.
fn details(phase: &Phase) -> Option<DataList> {
    let (offer, file) = match phase {
        Phase::Available(offer) | Phase::Downloading(offer) | Phase::Installing(offer) => {
            (offer, None)
        }
        Phase::Ready { offer, file } => (offer, Some(file)),
        _ => return None,
    };
    let Offer {
        version,
        release_id,
        rollout_id,
        recovery,
        changes,
        truncated,
    } = offer;
    let mut list = DataList::new()
        .label("Offered update")
        .text("Version", version)
        .text("Release", release_id)
        .text("Rollout", rollout_id.as_deref().unwrap_or("None"))
        .text(
            "Reason",
            if *recovery {
                "Replaces the revoked release that runs"
            } else {
                "A newer version"
            },
        );
    if let Some(file) = file {
        list = list.text("File", file);
    }
    for (label, notes) in changes {
        list = list.text(label, if notes.is_empty() { "No notes" } else { notes });
    }
    if *truncated {
        list = list.text("History", "Older releases omitted");
    }
    Some(list)
}

/// Where the update is, in words.
fn status(phase: &Phase) -> Alert {
    use AlertVariant::{Destructive, Info, Neutral, Success, Warning};
    let version = build_info::VERSION;
    let (variant, title, text) = match phase {
        Phase::Idle => (
            Neutral,
            "Not checked yet".to_owned(),
            "Press the button to ask Shipmap for an update.".to_owned(),
        ),
        Phase::Updated => (
            Success,
            format!("Updated to {version}"),
            "The update was installed and confirmed.".to_owned(),
        ),
        Phase::DidNotFinish { version: target } => (
            Warning,
            format!("The update to {target} did not finish"),
            format!("Version {version} is still installed."),
        ),
        Phase::Checking => (
            Neutral,
            "Checking for updates…".to_owned(),
            "Asking Shipmap.".to_owned(),
        ),
        Phase::UpToDate => (
            Success,
            "Up to date".to_owned(),
            "This is the latest version.".to_owned(),
        ),
        Phase::NothingOffered => (
            Neutral,
            "Not your turn yet".to_owned(),
            "An update is being rolled out and has not reached this installation.".to_owned(),
        ),
        Phase::UnsupportedTarget => (
            Warning,
            "No package for this system".to_owned(),
            "The newest release was not built for it.".to_owned(),
        ),
        Phase::Revoked => (
            Destructive,
            "This version was revoked".to_owned(),
            "Nothing replaces it yet.".to_owned(),
        ),
        Phase::Stale { reason } => (
            Destructive,
            "Shipmap's answer was not trusted".to_owned(),
            format!("The channel's signed head was refused: {reason}."),
        ),
        Phase::Available(offer) => (
            Info,
            format!("Version {} is available", offer.version),
            "The publisher's signature is valid.".to_owned(),
        ),
        Phase::Downloading(offer) => (
            Info,
            format!("Downloading {}…", offer.version),
            "Its size and SHA-256 are checked against the signed manifest.".to_owned(),
        ),
        Phase::Ready { offer, .. } => (
            Success,
            format!("Version {} is ready to install", offer.version),
            "The file is what the publisher signed. The app closes to install it.".to_owned(),
        ),
        Phase::Installing(offer) => (
            Info,
            format!("Installing {}…", offer.version),
            "The app is about to close.".to_owned(),
        ),
        Phase::Failed { step, message } => (Destructive, format!("{step} failed"), message.clone()),
        Phase::NotConfigured { message } => (
            Warning,
            "Updates are not set up".to_owned(),
            message.clone(),
        ),
    };
    Alert::new(&title).description(&text).variant(variant)
}
