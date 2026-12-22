//! Avoid software OpenGL composition on local X11 desktops with no GPU device.
//! Leave other displays and explicit renderer preferences to WebKit.
use std::path::Path;

fn software_only(
    display: Option<&str>,
    wayland: bool,
    configured: bool,
    exists: impl Fn(&Path) -> std::io::Result<bool>,
) -> bool {
    !wayland
        && !configured
        && display.is_some_and(|value| value.starts_with(':'))
        && ["/dev/dri", "/dev/nvidiactl", "/dev/dxg"]
            .iter()
            .all(|device| matches!(exists(Path::new(device)), Ok(false)))
}

#[cfg(target_os = "linux")]
pub(crate) fn configure_editor(view: &webkit2gtk::WebView) {
    use std::env;
    use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};

    let configured = [
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "WEBKIT_FORCE_COMPOSITING_MODE",
        "LIBGL_ALWAYS_INDIRECT",
    ]
    .iter()
    .any(|key| env::var_os(key).is_some());
    if software_only(
        env::var("DISPLAY").ok().as_deref(),
        env::var_os("WAYLAND_DISPLAY").is_some(),
        configured,
        Path::try_exists,
    ) {
        if let Some(settings) = WebViewExt::settings(view) {
            settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_x11_without_a_device_uses_software() {
        for display in [":0", ":1.0", ":99"] {
            assert!(software_only(Some(display), false, false, |_| Ok(false)));
        }
        for device in ["/dev/dri", "/dev/nvidiactl", "/dev/dxg"] {
            assert!(!software_only(Some(":0"), false, false, |p| {
                Ok(p == Path::new(device))
            }));
        }
    }

    #[test]
    fn preserve_unknown_hardware_remote_sessions_wayland_and_overrides() {
        for display in [None, Some(""), Some("localhost:10.0"), Some("host:2")] {
            assert!(!software_only(display, false, false, |_| Ok(false)));
        }
        assert!(!software_only(Some(":0"), true, false, |_| Ok(false)));
        assert!(!software_only(Some(":0"), false, true, |_| Ok(false)));
        assert!(!software_only(Some(":0"), false, false, |_| {
            Err(std::io::ErrorKind::PermissionDenied.into())
        }));
    }
}
