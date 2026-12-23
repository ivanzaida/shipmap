//! A desktop app for trying everything Shipmap gives to desktop apps by hand,
//! on Windows and macOS. See `README.md` for what it can do and how to build
//! and package it.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod build_info;
mod engine;
mod log;
mod options;
mod ui;

use lurq::app::wgpu_render::WgpuRenderEngine;
use lurq::app::winit_shell::WinitWindow;
use lurq::app::{App, Tree};

fn main() {
    let mut app = App::new();
    // The window opens light or dark, as the system is.
    app.read_system_appearance();
    let mut tree = Tree::new();
    tree.set_render_engine_factory(|| Box::new(WgpuRenderEngine::new()));
    tree.mount_root::<ui::DemoApp>(&mut app, ());
    WinitWindow::new(app, tree)
        .with_title("Shipmap Demo")
        .with_size(640, 640)
        .with_min_size(520, 480)
        .run();
}
