//! Only the native folder picker may grant access to absolute image URLs.
//! A grant is scoped to one directory identity, never to its descendants.
use super::*;
use tauri::Manager;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct FolderGrant {
    path: PathBuf,
    identity: (u64, u64),
}

impl FolderGrant {
    fn open(&self) -> Result<Arc<Directory>> {
        let directory = Directory::open(&self.path)?;
        if identity(&directory.file)? != self.identity {
            return Err("Image folder was replaced. Choose it again.".into());
        }
        Ok(directory)
    }
}

fn settings(app: &AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(error)?
        .join("image-folders.json"))
}

pub(crate) fn restore_image_folders(app: &AppHandle) {
    let Ok(path) = settings(app) else { return };
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 512 * 1024) {
        return;
    }
    let Ok(bytes) = fs::read(path) else { return };
    let Ok(grants) = serde_json::from_slice::<Vec<FolderGrant>>(&bytes) else {
        return;
    };
    if let Ok(mut store) = registry().lock() {
        for grant in grants.into_iter().take(64) {
            if let Ok(handle) = token("image-folder") {
                store.folders.insert(handle, grant);
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn resources_choose_image_folder(app: AppHandle) -> Result<Option<String>> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择图片文件夹，允许此设备预览该目录的图片")
        .pick_folder(move |selected| {
            let _ = send.send(selected);
        });
    let Some(selected) = receive.await.map_err(error)? else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(error)?
        .canonicalize()
        .map_err(error)?;
    if path.parent().is_none() {
        return Err("Choose a dedicated image directory".into());
    }
    let directory = Directory::open(&path)?;
    let grant = FolderGrant {
        path,
        identity: identity(&directory.file)?,
    };
    let handle = token("image-folder")?;
    let settings = settings(&app)?;
    let mut store = registry().lock().map_err(error)?;
    let mut grants: Vec<&FolderGrant> = store
        .folders
        .values()
        .filter(|old| old.path != grant.path)
        .collect();
    if grants.len() >= 64 {
        return Err("Image folder limit reached".into());
    }
    grants.push(&grant);
    let bytes = serde_json::to_vec(&grants).map_err(error)?;
    if bytes.len() >= 512 * 1024 {
        return Err("Image folder limit reached".into());
    }
    fs::create_dir_all(settings.parent().ok_or("Missing preferences directory")?).map_err(error)?;
    let temporary = settings.with_extension(format!("{handle}.tmp"));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(error)?;
    let result = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result.and_then(|_| fs::rename(&temporary, &settings)) {
        let _ = fs::remove_file(temporary);
        return Err(error(e));
    }
    store.folders.retain(|_, old| old.path != grant.path);
    store.folders.insert(handle.clone(), grant);
    Ok(Some(handle))
}

pub(super) fn authorized_directory(handle: &str) -> Result<Arc<Directory>> {
    let grant = registry()
        .lock()
        .map_err(error)?
        .folders
        .get(handle)
        .cloned()
        .ok_or("Choose the image directory first")?;
    grant.open()
}

pub(super) fn authorized_file(url: &str) -> Result<File> {
    if url.len() > 4096 || url.contains(['?', '#', '\\']) || url.starts_with("file:////") {
        return Err("Invalid image file URL".into());
    }
    let url = reqwest::Url::parse(url).map_err(error)?;
    if url.scheme() != "file" || url.host_str().is_some() {
        return Err("Expected a local file URL".into());
    }
    let path = url.to_file_path().map_err(|_| "Invalid image file URL")?;
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("Image filename missing")?;
    let parent = path.parent().ok_or("Image directory missing")?;
    let key = reqwest::Url::from_directory_path(parent).map_err(|_| "Invalid image directory")?;
    // Compare URL forms because canonical Windows picker paths may have a verbatim prefix.
    let grant = registry()
        .lock()
        .map_err(error)?
        .folders
        .values()
        .find(|folder| {
            reqwest::Url::from_directory_path(&folder.path).is_ok_and(|base| base == key)
        })
        .cloned()
        .ok_or("This image folder is not authorized on this device")?;
    managed_parts(&encode_segment(name))?;
    grant.open()?.child(name, false)
}

#[tauri::command]
pub(crate) fn resources_forget_image_folders(app: AppHandle) -> Result<bool> {
    let path = settings(&app)?;
    let mut store = registry().lock().map_err(error)?;
    match fs::remove_file(path) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(error(e)),
    }
    store.folders.clear();
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_folder_grants_survive_roundtrip_without_authorizing_siblings_or_descendants() {
        let root = std::env::temp_dir().join(token("milkup-folder-test").unwrap());
        let chosen = root.join("图片 (1)");
        let secondary = chosen.join("subfolder");
        fs::create_dir_all(&secondary).unwrap();
        let chosen = chosen.canonicalize().unwrap();
        let handle = token("folder").unwrap();
        let directory = Directory::open(&chosen).unwrap();
        let grant = FolderGrant {
            path: chosen.clone(),
            identity: identity(&directory.file).unwrap(),
        };
        let stored = serde_json::to_vec(&grant).unwrap();
        registry()
            .lock()
            .unwrap()
            .folders
            .insert(handle.clone(), serde_json::from_slice(&stored).unwrap());
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(7, 3)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let bytes = bytes.into_inner();
        let id = token("draft").unwrap();
        let source =
            resources_grant_clipboard(id.clone(), "test.png".into(), bytes.clone(), true).unwrap();
        let prepared = resources_stage_image(
            id.clone(),
            source.id,
            ResourcePolicy::Folder(handle.clone()),
        )
        .unwrap();
        let asset = &prepared.assets[0];
        let url = asset.relative_path.clone();
        assert!(url.starts_with("file:///"));
        assert!(!url.contains(['(', ')', ' ']));
        assert_eq!(
            resources_resolve_image(id.clone(), url.clone())
                .unwrap()
                .data,
            bytes
        );
        resources_validate_assets(prepared.id.clone(), id.clone(), vec![asset.id.clone()]).unwrap();
        for location in [root.join("x.png"), secondary.join("x.png")] {
            fs::write(&location, &bytes).unwrap();
            let other = reqwest::Url::from_file_path(location).unwrap().to_string();
            assert!(resources_resolve_image(id.clone(), other).is_err());
        }
        registry().lock().unwrap().folders.remove(&handle);
        assert!(resources_resolve_image(id, url).is_err());
        resources_abort(prepared.id).unwrap();
        drop(directory);
        fs::remove_dir_all(root).unwrap();
    }
}
