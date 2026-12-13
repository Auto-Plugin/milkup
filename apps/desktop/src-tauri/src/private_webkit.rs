//! Validate the loader's actual choices before any UI or helper dispatch.
//! Package verification authenticates the bytes. Startup checks the protected
//! installation marker and mapped file identities without rehashing the DSOs.
#[path = "private_webkit_contract.rs"]
mod contract;

use contract::{valid_sha256, LIBDIR};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const SONAMES: [&str; 2] = ["libwebkit2gtk-4.1.so.0", "libjavascriptcoregtk-4.1.so.0"];

fn marker_matches(expected: &str, contents: &[u8]) -> bool {
    valid_sha256(expected) && contents.strip_suffix(b"\n") == Some(expected.as_bytes())
}

fn protected(uid: u32, mode: u32) -> bool {
    uid == 0 && mode & 0o6022 == 0
}

fn valid_name(soname: &str, filename: &str) -> bool {
    filename == soname
        || filename
            .strip_prefix(soname)
            .and_then(|suffix| suffix.strip_prefix('.'))
            .is_some_and(|version| {
                version
                    .split('.')
                    .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            })
}

#[derive(Debug, PartialEq, Eq)]
struct Library {
    path: String,
    dev: u64,
    ino: u64,
}

// Linux dev_t encodes the low 12 major and 8 minor bits in the low 20
// bits. procfs prints both full components in hex, including extended minors.
fn device(value: &str) -> Result<u64> {
    let (major, minor) = value.split_once(':').ok_or("Malformed maps device")?;
    let major = u64::from(u32::from_str_radix(major, 16)?);
    let minor = u64::from(u32::from_str_radix(minor, 16)?);
    Ok(
        ((major & 0xfff) << 8)
            | ((major & !0xfff) << 32)
            | (minor & 0xff)
            | ((minor & !0xff) << 12),
    )
}

fn verify_maps(maps: &str, libraries: &[Library; 2]) -> Result<()> {
    let mut executable = [false; 2];
    for line in maps.lines() {
        // Preserve spaces and the kernel's " (deleted)" suffix in pathnames.
        let mut fields = line.splitn(6, ' ');
        let Some(perms) = fields.nth(1) else { continue };
        let Some(dev) = fields.nth(1) else { continue };
        let Some(ino) = fields.next() else { continue };
        let Some(path) = fields.next() else { continue };
        let path = path.trim_start_matches(' ');
        let name = path.rsplit('/').next().unwrap_or_default();
        let index = if name.starts_with("libwebkit2gtk-") {
            0
        } else if name.starts_with("libjavascriptcoregtk-") {
            1
        } else {
            continue;
        };
        let file = &libraries[index];
        if path != file.path || device(dev)? != file.dev || ino.parse::<u64>()? != file.ino {
            return Err("Unexpected or replaced WebKit/JSC mapping".into());
        }
        executable[index] |= perms == "r-xp";
    }
    if executable != [true, true] {
        return Err("Missing executable WebKit/JSC mappings".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::fs::{self, Metadata};
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    const MARKER: &str = "/usr/share/milkup/private-webkit-install.sha256";

    fn protected_file(path: &Path) -> Result<Metadata> {
        for directory in path.ancestors().skip(1) {
            let meta = fs::symlink_metadata(directory)?;
            if !meta.is_dir() || !protected(meta.uid(), meta.mode()) {
                return Err("Insecure private runtime directory".into());
            }
        }
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_file() || !protected(meta.uid(), meta.mode()) {
            return Err("Insecure private runtime file".into());
        }
        Ok(meta)
    }

    fn library(soname: &str) -> Result<Library> {
        let alias = Path::new(LIBDIR).join(soname);
        let meta = fs::symlink_metadata(&alias)?;
        let path = if meta.is_symlink() {
            let target = fs::read_link(&alias)?;
            let name = target.to_str().ok_or("Invalid library link")?;
            // Only the direct, relative SONAME -> versioned file alias is valid.
            if meta.uid() != 0 || !valid_name(soname, name) {
                return Err("Unexpected private library link".into());
            }
            Path::new(LIBDIR).join(name)
        } else {
            alias
        };
        let file = protected_file(&path)?;
        Ok(Library {
            path: path.to_str().ok_or("Invalid library path")?.to_owned(),
            dev: file.dev(),
            ino: file.ino(),
        })
    }

    pub(crate) fn verify(expected: &str) -> Result<()> {
        for key in [
            "LD_LIBRARY_PATH",
            "LD_PRELOAD",
            "LD_AUDIT",
            "WEBKIT_EXEC_PATH",
            "WEBKIT_INJECTED_BUNDLE_PATH",
            "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS",
        ] {
            if std::env::var_os(key).is_some_and(|v| !v.is_empty()) {
                return Err(format!("Unsupported private runtime override: {key}").into());
            }
        }
        let marker = protected_file(Path::new(MARKER))?;
        if marker.len() != 65 || !marker_matches(expected, &fs::read(MARKER)?) {
            return Err("Application and private runtime installation do not match".into());
        }
        let libraries = [library(SONAMES[0])?, library(SONAMES[1])?];
        let maps = fs::read("/proc/self/maps")?;
        verify_maps(&String::from_utf8_lossy(&maps), &libraries)
    }
}

#[cfg(target_os = "linux")]
pub(crate) use linux::verify;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_binds_exactly_one_lowercase_digest_and_lf() {
        let digest = "0123456789abcdef".repeat(4);
        let marker = format!("{digest}\n");
        assert!(marker_matches(&digest, marker.as_bytes()));
        assert!(!marker_matches(&"f".repeat(64), marker.as_bytes()));
        for bad in [
            digest.to_uppercase(),
            "g".repeat(64),
            "0".repeat(63),
            "0".repeat(65),
            format!("{digest}\n"),
        ] {
            assert!(!valid_sha256(&bad));
        }
        for ending in ["", "\r\n", " \n", "\n\n", "\nextra"] {
            assert!(!marker_matches(
                &digest,
                format!("{digest}{ending}").as_bytes()
            ));
        }
    }

    #[test]
    fn runtime_files_and_directories_require_root_ownership_and_safe_modes() {
        assert!(protected(0, 0o100644));
        assert!(protected(0, 0o040755));
        assert!(!protected(1000, 0o100444));
        for mode in [0o100664, 0o040757, 0o104755, 0o102755] {
            assert!(!protected(0, mode));
        }
    }

    #[test]
    fn soname_link_cannot_leave_the_private_directory_or_switch_abi() {
        for so in SONAMES {
            assert!(valid_name(so, so));
            assert!(valid_name(so, &format!("{so}.12.3")));
            for bad in [
                format!("/tmp/{so}.1"),
                format!("../{so}.1"),
                format!("{so}.1/../other"),
                format!("{so}.1..2"),
                format!("{so}.1.old"),
                so.replace(".so.0", ".so.1"),
            ] {
                assert!(!valid_name(so, &bad));
            }
        }
    }

    #[test]
    fn linux_device_numbers_include_high_bits() {
        assert_eq!(device("08:01").unwrap(), 0x801);
        assert_eq!(device("1234:5678").unwrap(), 0x1000_0562_3478);
        assert!(device("08").is_err());
    }

    #[test]
    fn both_libraries_need_executable_mappings_with_matching_device_inode_and_path() {
        let files = SONAMES.map(|so| Library {
            path: format!("{LIBDIR}/{so}.10.4"),
            dev: 0x801,
            ino: if so == SONAMES[0] { 42 } else { 43 },
        });
        let [web, jsc] = &files;
        let first = format!("1000-2000 r-xp 00001000 08:01 42     {}\n", web.path);
        let second = format!("2000-3000 r-xp 00002000 08:01 43     {}\n", jsc.path);
        let maps = format!(
            "0000-1000 r--p 00000000 08:01 42   {}\n{first}{second}3000-4000 rw-p 0 00:00 0\n",
            web.path
        );
        verify_maps(&maps, &files).unwrap();
        for invalid in [
            first.clone(),
            second.clone(),
            maps.replace("r-xp", "r--p"),
            maps.replace("08:01 42", "08:02 42"),
            maps.replace("08:01 43", "08:01 42"),
            maps.replace("08:01", "broken"),
            maps.replace(&web.path, &format!("{} (deleted)", web.path)),
            maps.replace(&jsc.path, &format!("/usr/lib/{}", SONAMES[1])),
            maps.clone() + &first.replace(LIBDIR, "/tmp/other library"),
            maps.clone() + &second.replace(".10.4", ".10.3"),
        ] {
            assert!(verify_maps(&invalid, &files).is_err(), "{invalid}");
        }
    }
}
