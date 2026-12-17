//! Consume file drops at the GTK boundary before WebKit can navigate to a URI.
use gtk::{
    gdk::{Atom, DragAction, DragContext},
    glib,
    prelude::*,
};
use std::{
    cell::RefCell,
    path::{Component, PathBuf},
    rc::Rc,
};
use tauri::{Emitter, EventTarget, WebviewWindow};
use webkit2gtk::{WebView, WebViewExt};

const URI_LIST: &str = "text/uri-list";
const MAX_URI_BYTES: i32 = 128 * 1024;
const MAX_IMAGES: usize = 8;

struct PendingDrop {
    context: DragContext,
    time: u32,
    x: f64,
    y: f64,
}

fn local_image(uri: &str) -> Option<PathBuf> {
    if uri.contains(['\0', '?', '#']) {
        return None;
    }
    let (path, host) = glib::filename_from_uri(uri).ok()?;
    if host.is_some_and(|host| !host.is_empty() && !host.eq_ignore_ascii_case("localhost"))
        || !path.is_absolute()
        || path.components().any(|part| part == Component::ParentDir)
    {
        return None;
    }
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg"
    )
    .then_some(path)
}

fn image_paths<'a>(uris: impl IntoIterator<Item = &'a str>) -> Option<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for path in uris.into_iter().filter_map(local_image) {
        // Only the resource broker can grant access. Ignore folders (even ones
        // named *.png), symlinks, and other files in a mixed selection.
        if paths.contains(&path) || !path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
            continue;
        }
        if paths.len() == MAX_IMAGES {
            return None;
        }
        paths.push(path);
    }
    (!paths.is_empty()).then_some(paths)
}

fn deliver(window: &WebviewWindow, drop: &PendingDrop, data: &gtk::SelectionData) -> bool {
    if !(1..=MAX_URI_BYTES).contains(&data.length()) {
        return false;
    }
    let Some(paths) = image_paths(data.uris().iter().map(|s| s.as_str())) else {
        return false;
    };
    let Ok(id) = crate::resources::issue_drop(paths) else {
        return false;
    };
    let payload = serde_json::json!({ "id": id, "x": drop.x, "y": drop.y });
    if window
        .emit_to(
            EventTarget::webview_window("main"),
            "milkup-image-drop",
            payload,
        )
        .is_err()
    {
        crate::resources::discard_drop(&id);
        return false;
    }
    true
}

pub(crate) fn attach(view: &WebView, window: WebviewWindow) {
    if window.label() != "main" {
        return;
    }
    let target = Atom::intern(URI_LIST);
    // WebKitGTK normally registers the URI target itself. Preserve all of its
    // existing text/HTML targets and never enable GTK's automatic drop handling.
    match view.drag_dest_get_target_list() {
        Some(list) if list.find(&target).is_none() => list.add_uri_targets(0),
        Some(_) => {}
        None => view.drag_dest_set(
            gtk::DestDefaults::empty(),
            &[gtk::TargetEntry::new(
                URI_LIST,
                gtk::TargetFlags::empty(),
                0,
            )],
            DragAction::COPY,
        ),
    }
    view.connect_drag_motion(move |view, context, _, _, time| {
        if !context.list_targets().contains(&target) {
            return false;
        }
        view.stop_signal_emission_by_name("drag-motion");
        context.drag_status(context.actions() & DragAction::COPY, time);
        true
    });

    // GTK emits drag-leave before drag-drop. Request bytes only on the actual
    // drop and use its coordinates, never a preceding hover position.
    let pending = Rc::new(RefCell::new(None::<PendingDrop>));
    let requests = pending.clone();
    view.connect_drag_drop(move |view, context, x, y, time| {
        if !context.list_targets().contains(&target) {
            return false;
        }
        view.stop_signal_emission_by_name("drag-drop");
        if requests
            .borrow()
            .as_ref()
            .is_some_and(|p| &p.context == context)
        {
            return true;
        }
        let zoom = view.zoom_level();
        if !context.actions().contains(DragAction::COPY)
            || context.drag_get_source_widget().is_some()
            || !zoom.is_finite()
            || zoom <= 0.0
        {
            context.drag_finish(false, false, time);
            return true;
        }
        let previous = requests.replace(Some(PendingDrop {
            context: context.clone(),
            time,
            x: f64::from(x) / zoom,
            y: f64::from(y) / zoom,
        }));
        if let Some(old) = previous {
            old.context.drag_finish(false, false, old.time);
        }
        view.drag_get_data(context, &target, time);
        true
    });
    view.connect_drag_data_received(move |view, context, _, _, data, _, _| {
        let request = pending.borrow_mut().take_if(|p| &p.context == context);
        if data.target() != target && request.is_none() {
            return;
        }
        // WebKit installs after-handlers. Stop even an empty, over-limit or
        // duplicate URI reply here; only the matching pending gesture can issue.
        view.stop_signal_emission_by_name("drag-data-received");
        let Some(drop) = request else {
            return;
        };
        let accepted = data.target() == target && deliver(&window, &drop, data);
        context.drag_finish(accepted, false, drop.time);
        if !accepted {
            let _ = window.emit_to(
                EventTarget::webview_window("main"),
                "milkup-image-drop-error",
                (),
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_local_image_uris_once_and_excludes_remote_or_nonimage_targets() {
        assert_eq!(
            local_image("file:///tmp/%E5%9B%BE%20a%2520%23.PNG"),
            Some(PathBuf::from("/tmp/图 a%20#.PNG"))
        );
        for uri in [
            "https://example.invalid/image.png",
            "file://other-host/tmp/image.png",
            "file:///tmp/../image.png",
            "file:///tmp/file.md",
            "file:///tmp/image.png?query",
            "file:///tmp/invalid%00.png",
            "file:relative.png",
        ] {
            assert!(local_image(uri).is_none(), "{uri}");
        }
    }

    #[test]
    fn mixed_drops_keep_regular_images_once_in_order_and_reject_oversize_batches() {
        let dir = std::env::temp_dir().join(crate::workspace::id("image-drop").unwrap());
        std::fs::create_dir(&dir).unwrap();
        let folder = dir.join("folder.png");
        std::fs::create_dir(&folder).unwrap();
        let files: Vec<_> = (0..=MAX_IMAGES)
            .map(|index| {
                let path = dir.join(format!("图 {index}.png"));
                std::fs::write(&path, b"fixture").unwrap();
                glib::filename_to_uri(&path, None).unwrap().to_string()
            })
            .collect();
        let folder_uri = glib::filename_to_uri(&folder, None).unwrap();
        assert!(image_paths([folder_uri.as_str(), "file:///tmp/readme.md"]).is_none());
        assert_eq!(
            image_paths([
                files[1].as_str(),
                folder_uri.as_str(),
                "https://example.invalid/x.jpg",
                files[1].as_str(),
                files[0].as_str(),
            ]),
            Some(vec![dir.join("图 1.png"), dir.join("图 0.png")])
        );
        assert_eq!(
            image_paths(files[..MAX_IMAGES].iter().map(String::as_str))
                .unwrap()
                .len(),
            MAX_IMAGES
        );
        assert!(image_paths(files.iter().map(String::as_str)).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
