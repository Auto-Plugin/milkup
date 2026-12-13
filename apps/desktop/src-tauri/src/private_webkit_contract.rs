//! Values shared by the linker and the pre-dispatch check.
pub const LIBDIR: &str = "/opt/milkup/runtime/webkitgtk-2.54.4/lib/x86_64-linux-gnu";

pub fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
