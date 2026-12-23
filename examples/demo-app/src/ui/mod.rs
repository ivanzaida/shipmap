//! The window: the version that runs, over four pages. The engine is given to
//! the pages once; each page renders only for the signals it reads.

mod installation;
mod log;
mod options;
mod update;

use crate::build_info;
use crate::engine::Engine;
use lurq::app::component::Component;
use lurq::app::ctx::Ctx;
use lurq::app::theme::{PaletteColor, TypographyStyle};
use lurq::components::{Column, Text};
use lurq::core::Signal;
use lurq::node::dimension::Dimension;
use lurq::node::Element;
use lurq::ui::{Length, ScrollArea, ScrollAreaPart, Tab, Tabs, TabsVariant};

pub const FILL: Dimension = Dimension::Pct(100.0);

#[derive(Debug, Clone, Copy, PartialEq)]
enum Page {
    Update,
    Installation,
    Options,
    Log,
}

pub struct DemoApp {
    page: Signal<Page>,
}

impl Component for DemoApp {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        ctx.provide(Engine::start());
        Self {
            page: ctx.signal(Page::Update),
        }
    }

    fn render(&self, ctx: &mut Ctx) -> impl Into<Element> {
        let target = build_info::target();
        let tabs = Tabs::new(
            self.page.clone(),
            [
                Tab::new(Page::Update, "Update")
                    .panel(|| page(Element::component::<update::UpdatePage>(()))),
                Tab::new(Page::Installation, "Installation")
                    .panel(|| page(Element::component::<installation::InstallationPage>(()))),
                Tab::new(Page::Options, "Options")
                    .panel(|| page(Element::component::<options::OptionsPage>(()))),
                Tab::new(Page::Log, "Log").panel(|| page(Element::component::<log::LogPage>(()))),
            ],
        )
        .variant(TabsVariant::Line)
        .mount(ctx);

        Column::new()
            .width(FILL)
            .height(FILL)
            .padding(24.0)
            .spacing(16.0)
            .background(PaletteColor::Background)
            .child(
                Column::new()
                    .width(FILL)
                    .spacing(4.0)
                    .child(
                        Text::new(&format!("Shipmap Demo {}", build_info::VERSION))
                            .variant(TypographyStyle::Heading1)
                            .color(PaletteColor::Foreground),
                    )
                    .child(note(&format!(
                        "{} · {} · {} · {}",
                        target.platform,
                        target.arch,
                        target.package_type,
                        build_info::ENDPOINT.unwrap_or("no server")
                    ))),
            )
            .child(Column::new().width(FILL).flex(1.0).child(tabs))
    }
}

/// A page's content, which scrolls when the window is too low for it.
fn page(content: Element) -> Element {
    ScrollArea::new()
        .width(Length::Fill)
        .height(PAGE_HEIGHT)
        .style(ScrollAreaPart::Root, |s| s.padding_end(12.0))
        .child(content)
        .into()
}

/// The room a page has in the window's first size.
const PAGE_HEIGHT: f32 = 460.0;

/// A line that explains.
fn note(text: &str) -> Text {
    Text::new(text)
        .variant(TypographyStyle::Description)
        .color(PaletteColor::MutedForeground)
}

/// The name of the field under it.
fn field_label(text: &str) -> Text {
    Text::new(text)
        .variant(TypographyStyle::FieldLabel)
        .color(PaletteColor::Foreground)
}

/// The column a page is.
fn sections() -> Column {
    Column::new()
        .width(FILL)
        .spacing(16.0)
        .padding_vertical(12.0)
}

/// The engine the window's root provided.
fn engine(ctx: &mut Ctx) -> Engine {
    ctx.use_context::<Engine>()
        .expect("the root provides the engine")
}
