//! Native GTK drops are distinct from clipboard grants. Expose only a one-use
//! token until the editor has a current document, selection and approved handler.
use super::*;

const LIFETIME: Duration = Duration::from_secs(120);
const MAX_GROUPS: usize = 8;
struct Group {
    created: Instant,
    document_id: Option<String>,
    files: Vec<OpenedImage>,
}
fn groups() -> &'static Mutex<HashMap<String, Group>> {
    static GROUPS: OnceLock<Mutex<HashMap<String, Group>>> = OnceLock::new();
    GROUPS.get_or_init(Default::default)
}

fn store(group: Group) -> Result<String> {
    let mut entries = groups().lock().map_err(error)?;
    entries.retain(|_, item| item.created.elapsed() < LIFETIME);
    if entries.len() >= MAX_GROUPS {
        return Err("Too many pending drops".into());
    }
    let id = token("image-drop")?;
    let expires = group.created + LIFETIME;
    entries.insert(id.clone(), group);
    drop(entries);
    let cleanup = id.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(expires.into()).await;
        discard_drop(&cleanup);
    });
    Ok(id)
}

pub(crate) fn issue_drop(paths: Vec<PathBuf>) -> Result<String> {
    if paths.is_empty()
        || paths.iter().any(|path| {
            let extension = path
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            !matches!(
                extension.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" | "svg"
            )
        })
    {
        return Err("Only local images may be dropped".into());
    }
    store(Group {
        created: Instant::now(),
        document_id: None,
        files: open_images(paths)?,
    })
}

pub(crate) fn discard_drop(id: &str) {
    if let Ok(mut entries) = groups().lock() {
        entries.remove(id);
    }
}

fn take(id: &str) -> Result<Group> {
    groups()
        .lock()
        .map_err(error)?
        .remove(id)
        .filter(|group| group.created.elapsed() < LIFETIME)
        .ok_or_else(|| "Missing or expired image drop".into())
}

#[tauri::command]
pub(crate) fn resources_claim_drop(id: String, document_id: String) -> Result<String> {
    let mut group = take(&id)?;
    if group.document_id.is_some() || document_id.is_empty() || document_id.len() > 512 {
        return Err("Invalid image drop owner".into());
    }
    group.document_id = Some(document_id);
    store(group)
}
#[tauri::command]
pub(crate) fn resources_release_drop(id: String) {
    discard_drop(&id);
}

fn collect(id: &str, document_id: String, detached: bool) -> Result<Vec<ResourceSource>> {
    let group = take(id)?;
    if group.document_id.as_deref() != Some(document_id.as_str()) {
        return Err("Image drop belongs to a different document".into());
    }
    let expected = (!detached)
        .then(|| current_document(&document_id))
        .transpose()?;
    grant_images(document_id, expected, group.files)
}

#[tauri::command]
pub(crate) async fn resources_choose_drop(
    id: String,
    document_id: String,
    detached: bool,
) -> Result<Vec<ResourceSource>> {
    tauri::async_runtime::spawn_blocking(move || collect(&id, document_id, detached))
        .await
        .map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(token("milkup-drop-test").unwrap());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("图 a.png");
        let mut stream = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(10, 7)
            .write_to(&mut stream, ImageFormat::Png)
            .unwrap();
        fs::write(&path, stream.into_inner()).unwrap();
        (dir, path)
    }
    #[test]
    fn dropped_handles_rotate_and_cannot_cross_documents_or_be_reused() {
        let (dir, path) = sample();
        let first = issue_drop(vec![path.clone()]).unwrap();
        assert!(collect(&first, "d".into(), true).is_err());
        let first = issue_drop(vec![path.clone()]).unwrap();
        let ticket = resources_claim_drop(first.clone(), "d".into()).unwrap();
        assert_ne!(first, ticket);
        assert!(resources_claim_drop(first, "d".into()).is_err());
        assert!(collect(&ticket, "other".into(), true).is_err());
        assert!(collect(&ticket, "d".into(), true).is_err());
        let first = issue_drop(vec![path.clone()]).unwrap();
        resources_release_drop(first.clone());
        assert!(resources_claim_drop(first, "d".into()).is_err());
        let first = issue_drop(vec![path.clone()]).unwrap();
        let ticket = resources_claim_drop(first, "d".into()).unwrap();
        let selected = collect(&ticket, "d".into(), true).unwrap();
        assert!(collect(&ticket, "d".into(), true).is_err());
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].name, "图 a.png");
        let result = resources_embed_image("d".into(), selected[0].id.clone()).unwrap();
        assert_eq!(result.image.width, 10);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn drop_rejects_directory_non_image_and_partially_invalid_batch() {
        let (dir, path) = sample();
        let fake = dir.join("bad.png");
        fs::write(&fake, b"invalid image").unwrap();
        assert!(issue_drop(vec![dir.clone()]).is_err());
        assert!(issue_drop(vec![path.clone(); 9]).is_err());
        assert!(issue_drop(vec![PathBuf::from("../missing.png")]).is_err());
        let first = issue_drop(vec![path, fake]).unwrap();
        let ticket = resources_claim_drop(first, "bad-batch".into()).unwrap();
        assert!(collect(&ticket, "bad-batch".into(), true).is_err());
        assert!(!registry()
            .lock()
            .unwrap()
            .sources
            .values()
            .any(|item| item.document_id == "bad-batch"));
        fs::remove_dir_all(dir).unwrap();
    }
}
