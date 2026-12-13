use std::time::Duration;

use reqwest::{header, Client, StatusCode};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{utils::config::BundleType, State};
use tokio::sync::Mutex;

const RELEASES_API: &str = "https://api.github.com/repos/Auto-Plugin/milkup/releases";
const RELEASES_PAGE: &str = "https://github.com/Auto-Plugin/milkup/releases/tag/";
const PAGE_SIZE: usize = 25;
const MAX_PAGES: usize = 4;
const MAX_PAGE_BYTES: usize = 1024 * 1024;
// Same artifact ceiling as build-candidate.mjs and verify-candidate.mjs.
const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct OfficialReleases(Mutex<Option<Candidate>>);

impl OfficialReleases {
    fn begin_check(&self) -> Result<tokio::sync::MutexGuard<'_, Option<Candidate>>, String> {
        let mut cached = self
            .0
            .try_lock()
            .map_err(|_| "GitHub release check in progress")?;
        *cached = None;
        Ok(cached)
    }

    fn selected_page(&self) -> Result<String, String> {
        let cached = self
            .0
            .try_lock()
            .map_err(|_| "GitHub release check in progress")?;
        Ok(cached
            .as_ref()
            .ok_or("No applicable official release")?
            .official_page())
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum ReleaseStatus {
    Available { version: String },
    Current { version: String },
    Indeterminate,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Channel {
    Stable,
    Beta,
}

#[derive(Clone, Copy)]
enum Platform {
    Windows,
    LinuxDeb,
}

impl Platform {
    fn current() -> Option<Self> {
        let platform = Self::for_build(
            std::env::consts::OS,
            std::env::consts::ARCH,
            tauri::utils::platform::bundle_type(),
        )?;
        if matches!(platform, Self::LinuxDeb) && !std::path::Path::new("/usr/bin/dpkg").is_file() {
            return None;
        }
        Some(platform)
    }

    fn for_build(os: &str, arch: &str, bundle: Option<BundleType>) -> Option<Self> {
        match (os, arch, bundle) {
            ("windows", "x86_64", _) => Some(Self::Windows),
            // dpkg may also be present on systems running an RPM or an AppImage.
            ("linux", "x86_64", Some(BundleType::Deb)) => Some(Self::LinuxDeb),
            _ => None,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Windows => ".exe",
            Self::LinuxDeb => ".deb",
        }
    }

    fn package_version(self, asset: &str) -> Option<Version> {
        // build-candidate.mjs uses a 12-hex commit suffix for these x86_64 packages.
        let (package, commit) = asset
            .strip_prefix("milkup-")?
            .strip_suffix(self.extension())?
            .rsplit_once('-')?;
        if commit.len() != 12
            || !commit
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return None;
        }
        let version = match self {
            Self::Windows => package
                .strip_suffix("-windows-standard")
                .or_else(|| package.strip_suffix("-windows-offline"))?,
            Self::LinuxDeb => package.strip_suffix("-linux-deb")?,
        };
        if version.len() > 128 {
            return None;
        }
        Version::parse(version).ok()
    }
}

#[derive(Debug)]
struct Candidate {
    tag: String,
    version: Version,
}

fn tag_version(tag: &str) -> Option<Version> {
    if tag.len() > 128 {
        return None;
    }
    Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()
}

impl Candidate {
    fn official_page(&self) -> String {
        // The stored tag passed SemVer parsing. It contains no URL separators or escapes.
        format!("{RELEASES_PAGE}{}", self.tag)
    }
}

#[derive(Default)]
struct Selection {
    candidate: Option<Candidate>,
    observed_compatible: bool,
    uncertain_newer: bool,
}

impl Selection {
    fn observe(
        &mut self,
        release: Release,
        installed: &Version,
        channel: Channel,
        platform: Platform,
    ) {
        if release.draft {
            return;
        }
        let tag = tag_version(&release.tag_name);
        if matches!(channel, Channel::Stable)
            && (release.prerelease || tag.as_ref().is_some_and(|v| !v.pre.is_empty()))
        {
            return;
        }
        let mut usable = false;
        for asset in &release.assets {
            let Some(package) = platform.package_version(&asset.name) else {
                continue;
            };
            if Some(&package) == tag.as_ref() {
                usable |=
                    asset.state == "uploaded" && (1..=MAX_PACKAGE_BYTES).contains(&asset.size);
            } else if package.cmp_precedence(installed).is_gt()
                && (matches!(channel, Channel::Beta) || package.pre.is_empty())
            {
                // A filename can cast doubt on "current", but can never supply an open target.
                self.uncertain_newer = true;
            }
        }
        let Some(version) = tag else {
            return;
        };
        if version.major < installed.major {
            return;
        }
        let newer = version.cmp_precedence(installed).is_gt();
        let tagged_prerelease = !version.pre.is_empty();
        if !usable || release.prerelease != tagged_prerelease {
            if newer
                && release
                    .assets
                    .iter()
                    .any(|a| a.name.to_ascii_lowercase().ends_with(platform.extension()))
            {
                self.uncertain_newer = true;
            }
            return;
        }
        self.observed_compatible = true;
        if newer
            && self
                .candidate
                .as_ref()
                .is_none_or(|c| version.cmp_precedence(&c.version).is_gt())
        {
            self.candidate = Some(Candidate {
                tag: release.tag_name,
                version,
            });
        }
    }

    fn finish(self, installed: &Version, complete: bool) -> (ReleaseStatus, Option<Candidate>) {
        // Available means an applicable upgrade was observed, including when the list is truncated.
        match self.candidate {
            Some(c) => (
                ReleaseStatus::Available {
                    version: c.version.to_string(),
                },
                Some(c),
            ),
            None if complete && self.observed_compatible && !self.uncertain_newer => (
                ReleaseStatus::Current {
                    version: installed.to_string(),
                },
                None,
            ),
            None => (ReleaseStatus::Indeterminate, None),
        }
    }
}

// GitHub sometimes uses its immutable numeric repository route for pagination links.
// Only a link back into this exact listing can establish where the listing ends.
fn links_to_page(link: &str, page: usize) -> bool {
    let Some(target) = link
        .trim()
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
    else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(target) else {
        return false;
    };
    if url.origin().ascii_serialization() != "https://api.github.com"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !(url
            .path()
            .eq_ignore_ascii_case("/repos/Auto-Plugin/milkup/releases")
            || url.path() == "/repositories/1020659125/releases")
    {
        return false;
    }
    let mut pairs = url.query_pairs().collect::<Vec<_>>();
    pairs.sort_unstable();
    pairs.len() == 2
        && pairs[0].0 == "page"
        && pairs[0].1 == page.to_string()
        && pairs[1].0 == "per_page"
        && pairs[1].1 == PAGE_SIZE.to_string()
}

fn has_more_pages(headers: &header::HeaderMap, page: usize, count: usize) -> bool {
    if !headers.contains_key(header::LINK) {
        return count >= PAGE_SIZE;
    }
    let mut terminal = false;
    for header in headers.get_all(header::LINK) {
        let Ok(value) = header.to_str() else {
            return true;
        };
        for field in value.split(',') {
            let Some((target, relation)) = field.trim().split_once(';') else {
                return true;
            };
            match relation.trim() {
                "rel=\"first\"" | "rel=first" if page > 1 && links_to_page(target, 1) => (),
                "rel=\"prev\"" | "rel=prev" if page > 1 && links_to_page(target, page - 1) => {
                    terminal = true
                }
                "rel=\"last\"" | "rel=last" if links_to_page(target, page) => terminal = true,
                // A next, conflicting or unrecognized link cannot certify the final page.
                _ => return true,
            }
        }
    }
    !terminal
}

async fn discover(
    installed: &Version,
    channel: Channel,
    platform: Platform,
) -> Result<(ReleaseStatus, Option<Candidate>), String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("milkup-desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;
    scan_pages(installed, channel, platform, |page| {
        read_page(&client, page)
    })
    .await
}

async fn read_page(client: &Client, page: usize) -> Result<(Vec<Release>, bool), String> {
    // Always construct the next request locally. Never follow a Link or an asset URL.
    let response = client
        .get(format!("{RELEASES_API}?page={page}&per_page={PAGE_SIZE}"))
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    decode_page(response, page).await
}

async fn decode_page(
    mut response: reqwest::Response,
    page: usize,
) -> Result<(Vec<Release>, bool), String> {
    if response.status() != StatusCode::OK {
        return Err(format!(
            "GitHub Releases HTTP {}",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_PAGE_BYTES as u64)
    {
        return Err("GitHub release list too large".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if chunk.len() > MAX_PAGE_BYTES - bytes.len() {
            return Err("GitHub release list too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let releases: Vec<Release> =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid GitHub release list")?;

    let has_more = has_more_pages(response.headers(), page, releases.len());
    Ok((releases, has_more))
}

async fn scan_pages<F, R>(
    installed: &Version,
    channel: Channel,
    platform: Platform,
    mut read: F,
) -> Result<(ReleaseStatus, Option<Candidate>), String>
where
    F: FnMut(usize) -> R,
    R: std::future::Future<Output = Result<(Vec<Release>, bool), String>>,
{
    let mut selection = Selection::default();
    for page in 1..=MAX_PAGES {
        let (releases, has_more) = read(page).await?;
        if releases.len() > PAGE_SIZE {
            return Err("Unexpected GitHub release count".into());
        }
        for release in releases {
            selection.observe(release, installed, channel, platform);
        }
        if !has_more {
            return Ok(selection.finish(installed, true));
        }
    }
    Ok(selection.finish(installed, false))
}

#[tauri::command]
pub(crate) async fn official_release_check(
    releases: State<'_, OfficialReleases>,
) -> Result<ReleaseStatus, String> {
    let mut cached = releases.begin_check()?;
    let Some(platform) = Platform::current() else {
        return Ok(ReleaseStatus::Indeterminate);
    };
    #[derive(Deserialize)]
    struct Config {
        channel: Channel,
    }
    let config: Config =
        serde_json::from_str(include_str!("../../../../release/update-channel.json"))
            .map_err(|_| "Unknown release channel")?;
    let installed = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
    let (state, candidate) = tokio::time::timeout(
        Duration::from_secs(15),
        discover(&installed, config.channel, platform),
    )
    .await
    .map_err(|_| "GitHub release check timed out")??;
    *cached = candidate;
    Ok(state)
}

#[tauri::command]
pub(crate) fn official_release_open(releases: State<'_, OfficialReleases>) -> Result<(), String> {
    open_page(&releases.selected_page()?)
}

#[cfg(windows)]
fn open_page(page: &str) -> Result<(), String> {
    use std::ptr::null;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    let target: Vec<u16> = page.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            target.as_ptr(),
            null(),
            null(),
            1,
        )
    };
    if result as isize <= 32 {
        return Err("Cannot open official release page".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn open_page(page: &str) -> Result<(), String> {
    gtk::gio::AppInfo::launch_default_for_uri(page, None::<&gtk::gio::AppLaunchContext>)
        .map_err(|e| e.to_string())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn open_page(_: &str) -> Result<(), String> {
    Err("No supported release for this platform".into())
}

#[cfg(test)]
mod tests;
