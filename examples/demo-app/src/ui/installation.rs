//! What the SDK knows about this installation, and starting over as a new one.

use super::{engine, field_label, note, sections, FILL};
use crate::engine::Engine;
use lurq::app::component::Component;
use lurq::app::ctx::Ctx;
use lurq::components::{Column, Row};
use lurq::core::Signal;
use lurq::node::Element;
use lurq::ui::{Button, ButtonVariant, CodeBlock, DataList, Input};

pub struct InstallationPage {
    engine: Engine,
}

impl Component for InstallationPage {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        Self {
            engine: engine(ctx),
        }
    }

    fn render(&self, _ctx: &mut Ctx) -> impl Into<Element> {
        let facts = self.engine.facts.get();
        let floor = facts
            .head_floor
            .map_or("None".to_owned(), |number| format!("Number {number}"));
        sections()
            .child(
                DataList::new()
                    .label("Installation")
                    .text(
                        "Installation",
                        facts
                            .installation_id
                            .as_deref()
                            .unwrap_or("Not registered yet: the first check does it"),
                    )
                    .text("Credential", &facts.credential)
                    .text("Reports to send", &facts.queued_reports.to_string())
                    .text("Signed head", &facts.head)
                    .text("Newest head accepted", &floor)
                    .text(
                        "Head lists a newer version",
                        if facts.newer_in_head { "Yes" } else { "No" },
                    ),
            )
            .child(
                Row::new().child(
                    Button::new("Send reports now")
                        .id("send-reports")
                        .variant(ButtonVariant::Outline)
                        .disabled(facts.queued_reports == 0)
                        .on_click({
                            let engine = self.engine.clone();
                            move |_| engine.send_reports()
                        }),
                ),
            )
            .child(note(
                "What to tag a crash report with, in a crash tool of your own:",
            ))
            .child(
                CodeBlock::new(&facts.context)
                    .title("Update context")
                    .language("json")
                    .wrap(true),
            )
            .child(Element::component::<NewInstallation>(()))
    }
}

/// Its own component, so that typing the token renders no more than this.
struct NewInstallation {
    engine: Engine,
    token: Signal<String>,
}

impl Component for NewInstallation {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        Self {
            engine: engine(ctx),
            // Read by the input and the button's handler alone.
            token: Signal::new(String::new()),
        }
    }

    fn render(&self, _ctx: &mut Ctx) -> impl Into<Element> {
        Column::new()
            .width(FILL)
            .spacing(8.0)
            .child(note(
                "Start over as a new installation, in the channel of the options or, with an \
                 enrollment token, in its private channel. The token is not saved.",
            ))
            .child(field_label("Enrollment token (optional)"))
            .child(
                Input::new(self.token.clone())
                    .label("Enrollment token (optional)")
                    .placeholder("sme_…")
                    .id("token"),
            )
            .child(
                Row::new().child(
                    Button::new("Register as a new installation")
                        .id("register")
                        .variant(ButtonVariant::Destructive)
                        .on_click({
                            let engine = self.engine.clone();
                            let token = self.token.clone();
                            move |_| {
                                let typed = token.get_untracked().trim().to_owned();
                                engine.register_again(Some(typed).filter(|t| !t.is_empty()));
                                token.set(String::new());
                            }
                        }),
                ),
            )
    }
}
