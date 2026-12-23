//! What can be changed while the app runs.

use super::{engine, field_label, note, sections, FILL};
use crate::build_info;
use crate::engine::Engine;
use crate::options::{Freshness, Options};
use lurq::app::component::Component;
use lurq::app::ctx::Ctx;
use lurq::components::{Column, Row};
use lurq::core::Signal;
use lurq::node::Element;
use lurq::ui::{Button, ButtonVariant, Input, List, ListItem, SegmentedControl, Switch};

pub struct OptionsPage {
    engine: Engine,
}

impl Component for OptionsPage {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        Self {
            engine: engine(ctx),
        }
    }

    fn render(&self, _ctx: &mut Ctx) -> impl Into<Element> {
        let options = self.engine.options.get();
        let has_freshness_key = matches!(build_info::freshness_key(), Ok(Some(_)));

        let heads = SegmentedControl::controlled(
            options.freshness,
            [
                (Freshness::Off, "Off"),
                (Freshness::Monitor, "Monitor"),
                (Freshness::Enforce, "Enforce"),
            ],
            {
                let engine = self.engine.clone();
                move |chosen: &Freshness| {
                    engine.apply(Options {
                        freshness: *chosen,
                        ..engine.options.get_untracked()
                    });
                }
            },
        )
        .label("Signed channel heads")
        .disabled(!has_freshness_key);

        sections()
            .child(Element::component::<Channel>(()))
            .child(
                List::new()
                    .contained(true)
                    .title("SDK")
                    .item(
                        ListItem::new("Signed channel heads")
                            .description(if has_freshness_key {
                                "Monitor only records a bad head; Enforce refuses the answer."
                            } else {
                                "This build has no SHIPMAP_FRESHNESS_KEY."
                            })
                            .trailing(heads),
                    )
                    .item(self.switch(
                        "Report updates",
                        "Tell Shipmap how downloads and installs went.",
                        options.report_attempts,
                        |options, on| options.report_attempts = on,
                    ))
                    .item(self.switch(
                        "System credential store",
                        "Off keeps the credential in the state file, and registers a new installation.",
                        options.system_credential_store,
                        |options, on| options.system_credential_store = on,
                    )),
            )
            .child(
                List::new()
                    .contained(true)
                    .title("App")
                    .item(self.switch(
                        "Check in the background",
                        "About once a minute, less often after failures.",
                        options.auto_check,
                        |options, on| options.auto_check = on,
                    ))
                    .item(self.switch(
                        "Silent install",
                        "Windows: no window of the installer at all.",
                        options.quiet_install,
                        |options, on| options.quiet_install = on,
                    )),
            )
            .child(
                List::new()
                    .contained(true)
                    .title("Drills: every update must be refused")
                    .item(self.switch(
                        "Trust a stranger's key",
                        "The publisher's signature is then an unknown one.",
                        options.trust_stranger,
                        |options, on| options.trust_stranger = on,
                    ))
                    .item(self.switch(
                        "Allow only 64 KiB",
                        "Every package is then too large.",
                        options.small_limit,
                        |options, on| options.small_limit = on,
                    )),
            )
    }
}

impl OptionsPage {
    /// A row with a switch that sets one field of the options.
    fn switch(
        &self,
        name: &str,
        about: &str,
        on: bool,
        set: impl Fn(&mut Options, bool) + Send + Sync + 'static,
    ) -> ListItem {
        let engine = self.engine.clone();
        ListItem::new(name).description(about).trailing(
            Switch::new(name)
                .label_hidden(true)
                .on(on)
                .on_change(move |on| {
                    let mut next = engine.options.get_untracked();
                    set(&mut next, on);
                    engine.apply(next);
                }),
        )
    }
}

/// Its own component, so that typing renders no more than this.
struct Channel {
    engine: Engine,
    typed: Signal<String>,
}

impl Component for Channel {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        let engine = engine(ctx);
        Self {
            // Read by the input and the button's handler alone.
            typed: Signal::new(engine.options.get_untracked().channel),
            engine,
        }
    }

    fn render(&self, _ctx: &mut Ctx) -> impl Into<Element> {
        let save = {
            let engine = self.engine.clone();
            let typed = self.typed.clone();
            move || {
                engine.apply(Options {
                    channel: typed.get_untracked().trim().to_owned(),
                    ..engine.options.get_untracked()
                });
            }
        };
        Column::new()
            .width(FILL)
            .spacing(8.0)
            .child(field_label("Channel"))
            .child(
                Input::new(self.typed.clone())
                    .label("Channel")
                    .placeholder("The application's default")
                    .id("channel"),
            )
            .child(note(
                "Asked for at registration only: after a change, register as a new installation.",
            ))
            .child(
                Row::new().child(
                    Button::new("Save channel")
                        .id("save-channel")
                        .variant(ButtonVariant::Outline)
                        .on_click(move |_| save()),
                ),
            )
    }
}
