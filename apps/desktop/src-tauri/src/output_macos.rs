//! macOS output helpers run AppKit on a separate process's main thread. The
//! renderer receives a static snapshot and a private cwd, never a destination.
use super::*;
use std::{
    ffi::{CStr, OsStr, OsString},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::{OsStrExt, OsStringExt},
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        },
    },
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
};

#[path = "output_static_guard.rs"]
mod static_guard;

extern "C" {
    fn milkup_output_name_equal(a: *const u8, alen: usize, b: *const u8, blen: usize) -> i32;
    fn milkup_output_copy_security(source: i32, stage: i32) -> i32;
    fn milkup_output_native(
        mode: u8, input: *const u8, length: usize, letter: bool, landscape: bool,
        selected: *mut libc::c_char, capacity: usize,
    ) -> u8;
}

pub(crate) fn same_file_name(a: &OsStr, b: &OsStr) -> Result<bool> {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    match unsafe { milkup_output_name_equal(a.as_ptr(), a.len(), b.as_ptr(), b.len()) } {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err("Cannot compare macOS output names".into()),
    }
}

pub(super) fn copy_security(source: &File, stage: &File) -> Result<()> {
    if unsafe { milkup_output_copy_security(source.as_raw_fd(), stage.as_raw_fd()) } != 0 {
        return Err(error(io::Error::last_os_error()));
    }
    Ok(())
}

const PRIVATE_PREFIX: &str = "milkup-macos-output";
const DOCUMENT: &str = "document.pdf";
const RENDER_TIME: Duration = Duration::from_secs(90);
const PATH_LIMIT: usize = libc::PATH_MAX as usize;

struct Private(PathBuf);
impl Private {
    fn new() -> Result<Self> {
        let base = fs::canonicalize(std::env::temp_dir()).map_err(error)?;
        let path = base.join(crate::workspace::id(PRIVATE_PREFIX)?);
        fs::DirBuilder::new().mode(0o700).create(&path).map_err(error)?;
        Ok(Self(path))
    }

    fn pdf(&self) -> Result<Vec<u8>> {
        let file = fs::OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.0.join(DOCUMENT)).map_err(error)?;
        let metadata = file.metadata().map_err(error)?;
        if !metadata.is_file() || metadata.len() > MAX_PDF as u64 {
            return Err("Native PDF exceeds its file budget".into());
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.take(MAX_PDF as u64 + 1).read_to_end(&mut bytes).map_err(error)?;
        if bytes.len() > MAX_PDF {
            return Err("Native PDF exceeds its byte budget".into());
        }
        if !bytes.starts_with(b"%PDF-") || !bytes.trim_ascii_end().ends_with(b"%%EOF") {
            return Err("Incomplete native PDF".into());
        }
        Ok(bytes)
    }
}

impl Drop for Private {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Helper(Child);
impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

enum Reply {
    Selected(PathBuf),
    Cancelled,
    Confirmed,
    Pdf,
    Printed,
}

enum Event {
    Submit,
    Finished(u8, Vec<u8>),
}

fn read_events(mut pipe: impl Read, events: &mpsc::Sender<io::Result<Event>>) -> io::Result<()> {
    let mut code = [0];
    pipe.read_exact(&mut code)?;
    if code[0] == b'?' {
        events.send(Ok(Event::Submit)).map_err(io::Error::other)?;
        pipe.read_exact(&mut code)?;
    }
    let mut path = Vec::new();
    pipe.take(PATH_LIMIT as u64 + 1).read_to_end(&mut path)?;
    if path.len() > PATH_LIMIT {
        return Err(io::Error::other("Native output path exceeds its budget"));
    }
    let _ = events.send(Ok(Event::Finished(code[0], path)));
    Ok(())
}

fn invoke(
    job: &Job, private: &Private, mode: u8, data: Vec<u8>, paper: PageSize, landscape: bool,
) -> Result<Reply> {
    job.active()?;
    let mut child = Helper(Command::new(std::env::current_exe().map_err(error)?)
        .arg("--milkup-internal-output-helper")
        .arg(std::process::id().to_string())
        .arg(char::from(mode).to_string())
        .arg(if matches!(paper, PageSize::Letter) { "letter" } else { "a4" })
        .arg(if landscape { "landscape" } else { "portrait" })
        .current_dir(&private.0)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(error)?);
    let mut input = child.0.stdin.take().ok_or("Missing output helper input")?;
    let output = child.0.stdout.take().ok_or("Missing output helper reply channel")?;
    // The worker enforcing the lease must not block while a renderer reads a snapshot.
    let mut writer = Some(thread::spawn(move || -> io::Result<_> {
        input.write_all(&(data.len() as u32).to_le_bytes())?;
        input.write_all(&data)?;
        input.flush()?;
        Ok(input)
    }));
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        if let Err(e) = read_events(output, &send) {
            let _ = send.send(Err(e));
        }
    });
    let mut submitted = false;
    let mut deadline = Instant::now() + if mode == b'R' { RENDER_TIME } else { LEASE };
    loop {
        if !submitted {
            job.active()?;
        }
        if Instant::now() >= deadline {
            return Err(if submitted {
                "Printer submission outcome unknown after its deadline"
            } else {
                "Native macOS output exceeded its deadline"
            }.into());
        }
        let event = match receive.recv_timeout(Duration::from_millis(25)) {
            Ok(Ok(event)) => event,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            _ if submitted => return Err("Printer submission outcome unknown after helper exit".into()),
            _ => return Err("macOS output helper closed before returning its result".into()),
        };
        match event {
            Event::Submit if mode == b'T' && !submitted => {
                let mut input = writer.take().ok_or("Missing printer input")?.join()
                    .map_err(|_| "Printer input worker exited")?.map_err(error)?;
                // Sending the permit is the point at which the job may enter the spooler.
                let _state = job.state.lock().map_err(error)?;
                job.active()?;
                input.write_all(b"Y").map_err(error)?;
                submitted = true;
                deadline = Instant::now() + RENDER_TIME;
            }
            Event::Submit => return Err("Unexpected print submission request".into()),
            Event::Finished(b'P', path) if !submitted && !path.is_empty() => {
                let path = PathBuf::from(OsString::from_vec(path));
                if !path.is_absolute() {
                    return Err("Native picker returned a relative path".into());
                }
                return Ok(Reply::Selected(path));
            }
            Event::Finished(code, tail) if tail.is_empty() => return match code {
                b'C' if !submitted => Ok(Reply::Cancelled),
                b'Y' if !submitted => Ok(Reply::Confirmed),
                b'D' if !submitted => Ok(Reply::Pdf),
                b'T' if submitted => Ok(Reply::Printed),
                b'U' => Err("Unsupported macOS output API, paper setting or printer transport".into()),
                b'W' => Err("Unsupported print destination. Use Export PDF to save a document.".into()),
                b'B' => Err("Native PDF exceeds its budget".into()),
                b'G' => Err("Native PDF pagination or paper dimensions did not match".into()),
                _ => Err("Native macOS output operation failed".into()),
            },
            _ => return Err("Malformed macOS output helper reply".into()),
        }
    }
}

fn adopt(job: &Job, private: &Private, path: PathBuf, extension: &str) -> Result<Option<Target>> {
    if !path.extension().and_then(OsStr::to_str).is_some_and(|e| e.eq_ignore_ascii_case(extension)) {
        return Err("Unsupported output file extension".into());
    }
    job.active()?;
    let target = Target::adopt(&path, job.source.as_deref())?;
    job.protect_target(&target)?;
    if target.initial.is_some() {
        // Capture the fingerprint before asking for the final overwrite consent.
        match invoke(job, private, b'O', path.as_os_str().as_bytes().to_vec(), PageSize::A4, false)? {
            Reply::Confirmed => (),
            Reply::Cancelled => return Ok(None),
            _ => return Err("Overwrite confirmation unavailable".into()),
        }
    }
    job.active()?;
    target.verify(job.source.as_deref())?;
    Ok(Some(target))
}

pub(super) fn choose_target(job: &Arc<Job>, title: String) -> Result<Option<Target>> {
    let (mode, extension) = match job.format {
        Format::Html => (b'H', "html"),
        Format::Pdf => (b'F', "pdf"),
        Format::Print => return Err("Print uses the native print dialog".into()),
    };
    let private = Private::new()?;
    let title: String = title.chars().filter(|c| !c.is_control() && !"/\\:".contains(*c))
        .take(100).collect();
    let name = format!("{}.{}", if title.trim().is_empty() { "document" } else { title.trim() }, extension);
    match invoke(job, &private, mode, name.into_bytes(), PageSize::A4, false)? {
        Reply::Selected(path) => adopt(job, &private, path, extension),
        Reply::Cancelled => Ok(None),
        _ => Err("Output picker did not return a selection".into()),
    }
}

pub(super) fn render(job: &Arc<Job>, html: String, paper: PageSize, landscape: bool) -> Result<NativeResult> {
    job.active()?;
    validate_html(&html)?;
    static_guard::validate(&html)?;
    let private = Private::new()?;
    if !matches!(invoke(job, &private, b'R', html.into_bytes(), paper, landscape)?, Reply::Pdf) {
        return Err("macOS renderer did not finish the PDF".into());
    }
    if job.format == Format::Pdf {
        return Ok(NativeResult::Pdf(private.pdf()?, None));
    }
    match invoke(job, &private, b'T', Vec::new(), paper, landscape)? {
        Reply::Printed => Ok(NativeResult::Printed),
        Reply::Cancelled => Ok(NativeResult::Cancelled),
        _ => Err("Native print panel returned an invalid result".into()),
    }
}

#[no_mangle]
extern "C" fn milkup_output_authorize_printer() -> bool {
    let mut out = io::stdout().lock();
    let mut permit = [0];
    out.write_all(b"?").and_then(|_| out.flush()).is_ok()
        && io::stdin().read_exact(&mut permit).is_ok() && permit == *b"Y"
}

fn helper() -> Result<()> {
    let mut args = std::env::args().skip(2);
    let parent: libc::pid_t = args.next().ok_or("Missing host")?.parse().map_err(error)?;
    let mode = match args.next().as_deref() {
        Some("H") => b'H', Some("F") => b'F', Some("O") => b'O', Some("R") => b'R', Some("T") => b'T',
        _ => return Err("Invalid output mode".into()),
    };
    let letter = args.next().as_deref() == Some("letter");
    let landscape = args.next().as_deref() == Some("landscape");
    let dir = std::env::current_dir().map_err(error)?;
    let meta = fs::symlink_metadata(&dir).map_err(error)?;
    let base = fs::canonicalize(std::env::temp_dir()).map_err(error)?;
    let owned_name = dir.file_name().and_then(OsStr::to_str)
        .and_then(|s| s.strip_prefix("milkup-macos-output-"))
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()));
    if !owned_name || dir.parent() != Some(base.as_path()) || !meta.is_dir()
        || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0
        || parent <= 1 || unsafe { libc::getppid() } != parent {
        return Err("Missing private output session".into());
    }
    thread::spawn(move || loop {
        if unsafe { libc::getppid() } != parent {
            let _ = fs::remove_dir_all(&dir);
            std::process::exit(1);
        }
        thread::sleep(Duration::from_millis(50));
    });

    let mut size = [0; 4];
    let mut input = io::stdin().lock();
    input.read_exact(&mut size).map_err(error)?;
    let size = u32::from_le_bytes(size) as usize;
    let limit = if mode == b'R' { MAX_HTML } else { PATH_LIMIT };
    if size > limit { return Err("Native input exceeds its budget".into()); }
    let mut data = vec![0; size];
    input.read_exact(&mut data).map_err(error)?;
    drop(input);
    if mode == b'R' {
        let html = std::str::from_utf8(&data).map_err(error)?;
        validate_html(html)?;
        static_guard::validate(html)?;
        let limit = libc::rlimit { rlim_cur: MAX_PDF as _, rlim_max: MAX_PDF as _ };
        if unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &limit) } != 0 {
            return Err(error(io::Error::last_os_error()));
        }
    }
    let mut path = vec![0; PATH_LIMIT + 1];
    let code = unsafe { milkup_output_native(mode, data.as_ptr(), data.len(), letter, landscape,
                                              path.as_mut_ptr(), path.len()) };
    let mut out = io::stdout().lock();
    out.write_all(&[code]).map_err(error)?;
    if code == b'P' {
        let name = unsafe { CStr::from_ptr(path.as_ptr()) };
        out.write_all(name.to_bytes()).map_err(error)?;
    }
    out.flush().map_err(error)
}

pub(super) fn run_helper() {
    if helper().is_err() {
        std::process::exit(1);
    }
}
