use std::cell::Cell;
use std::rc::Rc;

use gtk::prelude::{AccelGroupExtManual, Cast, GtkWindowExt, ObjectExt, WidgetExt};
use gtk::{gdk, AccelFlags, AccelGroup};
use tauri::{Emitter, EventTarget, WebviewWindow};
use webkit2gtk::{InputMethodContextExt, WebViewExt};

pub(super) fn install(main: WebviewWindow) -> tauri::Result<()> {
    let destination = main.clone();
    main.with_webview(move |webview| {
        let page = webview.inner();
        let Some(window) = page
            .toplevel()
            .and_then(|widget| widget.downcast::<gtk::Window>().ok())
        else {
            return;
        };

        // The IME owns its shortcuts during preedit. Keep only this view's
        // lifecycle state so GTK can hand the accelerator back synchronously.
        let preedit = Rc::new(Cell::new(false));
        if let Some(context) = page.input_method_context() {
            let started = preedit.clone();
            context.connect_preedit_started(move |_| started.set(true));
            let finished = preedit.clone();
            context.connect_preedit_finished(move |_| finished.set(false));
        }

        let group = AccelGroup::new();
        for (modifiers, backward) in [
            (gdk::ModifierType::empty(), false),
            (gdk::ModifierType::SHIFT_MASK, true),
        ] {
            let target = destination.clone();
            let view = page.downgrade();
            let composing = preedit.clone();
            group.connect_accel_group(
                *gdk::keys::constants::F6,
                modifiers,
                AccelFlags::LOCKED,
                move |_, _, _, _| {
                    if composing.get()
                        || !view
                            .upgrade()
                            .is_some_and(|page| page.has_focus() && page.is_sensitive())
                    {
                        return false;
                    }
                    target
                        .emit_to(
                            EventTarget::window(target.label()),
                            "milkup-workspace-focus",
                            backward,
                        )
                        .is_ok()
                },
            );
        }
        window.add_accel_group(&group);
    })
}
