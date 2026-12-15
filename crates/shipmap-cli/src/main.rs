//! Shipmap command-line interface.
//!
//! M0 establishes argument parsing and the binary entry point. This client is
//! for post-build release operations only (for example artifact upload and
//! rollout control); it never builds, packages or modifies artifacts. Release
//! operations commands arrive in milestone M4.

use clap::Parser;

/// Shipmap release management CLI.
#[derive(Debug, Parser)]
#[command(name = "shipmap", version, about, arg_required_else_help = true)]
struct Cli {}

fn main() {
    let _cli = Cli::parse();
    println!("Shipmap CLI {}", env!("CARGO_PKG_VERSION"));
}

#[cfg(test)]
mod tests {
    use super::Cli;
    use clap::CommandFactory;

    #[test]
    fn command_definition_is_valid() {
        Cli::command().debug_assert();
    }
}
