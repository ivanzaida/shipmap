//! What happened, newest first.

use super::{engine, note, sections};
use crate::log::Log;
use lurq::app::component::Component;
use lurq::app::ctx::Ctx;
use lurq::node::Element;
use lurq::ui::CodeBlock;

pub struct LogPage {
    log: Log,
}

impl Component for LogPage {
    type Props = ();

    fn create(ctx: &mut Ctx) -> Self {
        Self {
            log: engine(ctx).log,
        }
    }

    fn render(&self, _ctx: &mut Ctx) -> impl Into<Element> {
        let lines = self.log.lines.get();
        let newest_first: Vec<&str> = lines.iter().rev().map(String::as_str).collect();
        sections().child(note("Newest first, times in UTC.")).child(
            CodeBlock::new(&newest_first.join("\n"))
                .title("demo.log")
                .wrap(true),
        )
    }
}
