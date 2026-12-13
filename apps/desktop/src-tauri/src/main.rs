#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "private-webkit")]
mod private_webkit;

fn main() {
    #[cfg(feature = "private-webkit")]
    if let Err(error) = private_webkit::verify(env!("MILKUP_WEBKIT_INSTALL_SHA256")) {
        eprintln!("Milkup private WebKit runtime unavailable: {error}");
        std::process::exit(1);
    }
    if milkup_mermaid_engine::run_helper_if_requested() {
        return;
    }
    #[cfg(target_os = "linux")]
    if milkup_desktop_lib::private_mermaid_linux::run_helper_if_requested() {
        return;
    }
    if milkup_desktop_lib::output::run_helper_if_requested() {
        return;
    }
    if milkup_desktop_lib::plugin_dom::run_helper_if_requested() {
        return;
    }
    milkup_desktop_lib::run()
}
