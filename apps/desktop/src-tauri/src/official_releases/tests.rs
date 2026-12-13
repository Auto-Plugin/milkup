use super::*;
use serde_json::json;

const INSTALLED: &str = "2.0.0-beta.10";
const SHA: &str = "b877746f5dfd";

fn version(input: &str) -> Version {
    Version::parse(input).unwrap()
}
fn name(v: &str, variant: &str) -> String {
    let ext = if variant == "linux-deb" {
        ".deb"
    } else {
        ".exe"
    };
    format!("milkup-{v}-{variant}-{SHA}{ext}")
}
fn release(v: &str, names: &[String]) -> Release {
    serde_json::from_value(json!({
        "tag_name":format!("v{v}"), "draft":false, "prerelease":!version(v).pre.is_empty(),
        "assets":names.iter().map(|n| json!({"name":n, "state":"uploaded","size":100})).collect::<Vec<_>>(),
        "html_url":"https://unrelated.invalid/do-not-follow"
    })).unwrap()
}
fn select(
    releases: Vec<Release>,
    channel: Channel,
    platform: Platform,
    complete: bool,
) -> (ReleaseStatus, Option<Candidate>) {
    let installed = version(INSTALLED);
    let mut selection = Selection::default();
    for r in releases {
        selection.observe(r, &installed, channel, platform);
    }
    selection.finish(&installed, complete)
}

#[test]
fn latest_v1_does_not_hide_nonlatest_v2_or_semver_order() {
    let mut selection = Selection::default();
    let installed = version(INSTALLED);
    // First API page may contain only maintained v1 records.
    for _ in 0..PAGE_SIZE {
        selection.observe(
            release("1.0.18", &["milkup.Setup.1.0.18.exe".into()]),
            &installed,
            Channel::Beta,
            Platform::Windows,
        );
    }
    for v in ["2.0.0-beta.99", "2.0.0-beta.100", "2.0.0-beta.11"] {
        selection.observe(
            release(v, &[name(v, "windows-standard")]),
            &installed,
            Channel::Beta,
            Platform::Windows,
        );
    }
    let (result, candidate) = selection.finish(&installed, true);
    assert_eq!(
        result,
        ReleaseStatus::Available {
            version: "2.0.0-beta.100".into()
        }
    );
    assert_eq!(
        candidate.unwrap().official_page(),
        "https://github.com/Auto-Plugin/milkup/releases/tag/v2.0.0-beta.100"
    );
}

#[test]
fn handles_complete_truncated_and_unknown_asset_lists() {
    let known = || release("2.1.0", &[name("2.1.0", "windows-offline")]);
    let unknown = || release("2.2.0", &["unrelated.exe".into()]);
    assert_eq!(
        select(vec![], Channel::Beta, Platform::Windows, false).0,
        ReleaseStatus::Indeterminate
    );
    assert_eq!(
        select(vec![unknown()], Channel::Beta, Platform::Windows, true).0,
        ReleaseStatus::Indeterminate
    );
    assert_eq!(
        select(
            vec![known(), unknown()],
            Channel::Beta,
            Platform::Windows,
            false
        )
        .0,
        ReleaseStatus::Available {
            version: "2.1.0".into()
        }
    );
    assert_eq!(
        select(vec![], Channel::Beta, Platform::Windows, true).0,
        ReleaseStatus::Indeterminate
    );
}

#[test]
fn compares_across_major_versions_ignoring_build_metadata() {
    let only_build = release(
        "2.0.0-beta.10+revision",
        &[name("2.0.0-beta.10+revision", "windows-standard")],
    );
    assert!(matches!(
        select(vec![only_build], Channel::Beta, Platform::Windows, true).0,
        ReleaseStatus::Current { .. }
    ));
    let future = release("3.0.0", &[name("3.0.0", "linux-deb")]);
    assert_eq!(
        select(vec![future], Channel::Stable, Platform::LinuxDeb, true).0,
        ReleaseStatus::Available {
            version: "3.0.0".into()
        }
    );
}

#[test]
fn stable_skips_drafts_and_both_kinds_of_prerelease_label() {
    let mut draft = release("3.0.0", &[name("3.0.0", "windows-standard")]);
    draft.draft = true;
    let mut flag = release("2.2.0", &[name("2.2.0", "windows-standard")]);
    flag.prerelease = true;
    let mut tag = release("2.0.0-rc.1", &[name("2.0.0-rc.1", "windows-standard")]);
    tag.prerelease = false;
    let stable = release("2.0.0", &[name("2.0.0", "windows-standard")]);
    assert_eq!(
        select(
            vec![draft, flag, tag, stable],
            Channel::Stable,
            Platform::Windows,
            true
        )
        .0,
        ReleaseStatus::Available {
            version: "2.0.0".into()
        }
    );
}

#[test]
fn accepts_only_versioned_packaging_contracts_for_the_actual_platform() {
    let v = "2.0.0-beta.11";
    for variant in ["windows-standard", "windows-offline"] {
        assert_eq!(
            Platform::Windows.package_version(&name(v, variant)),
            Some(version(v))
        );
        assert!(Platform::LinuxDeb
            .package_version(&name(v, variant))
            .is_none());
    }
    assert_eq!(
        Platform::LinuxDeb.package_version(&name(v, "linux-deb")),
        Some(version(v))
    );
    assert!(Platform::Windows
        .package_version(&name(v, "linux-deb"))
        .is_none());
    for filename in [
        name("2.0.0-beta.12", "windows-standard"),
        name(v, "windows-arm64"),
        name(v, "windows-standard").replace(SHA, "abcdef123"),
        name(v, "windows-standard") + ".sig",
        format!("other-{v}-windows-standard-{SHA}.exe"),
        format!("milkup-{v}-windows-standard-{SHA}Z.exe"),
    ] {
        assert!(
            Platform::Windows.package_version(&filename) != Some(version(v)),
            "{filename}"
        );
    }
    assert!(Platform::LinuxDeb
        .package_version("milkup_2.0.0_arm64.deb")
        .is_none());
    let other = release(v, &[name(v, "windows-offline")]);
    assert!(matches!(
        select(vec![other], Channel::Beta, Platform::LinuxDeb, true).0,
        ReleaseStatus::Indeterminate
    ));
}

#[test]
fn zero_byte_and_incomplete_assets_do_not_authorize_a_link() {
    for (state, size) in [("uploaded", 0), ("starter", 100)] {
        let v = "2.0.0-beta.11";
        let mut r = release(v, &[name(v, "windows-standard")]);
        r.assets[0].state = state.into();
        r.assets[0].size = size;
        let (status, candidate) = select(vec![r], Channel::Beta, Platform::Windows, true);
        assert_eq!(status, ReleaseStatus::Indeterminate);
        assert!(candidate.is_none());
    }
}

#[test]
fn validates_tag_before_constructing_an_official_link() {
    for s in [
        "../../elsewhere",
        "v2.0.0/other",
        "v2.0.0?redirect=https://evil.invalid",
        "v2.0.0#fragment",
        "v2.0.0%2Fabc",
        "v2.00.0",
        "v2.0.0-beta.01",
    ] {
        assert!(tag_version(s).is_none());
    }
    assert_eq!(tag_version("2.1.0"), tag_version("v2.1.0"));
    assert_eq!(
        serde_json::to_value(ReleaseStatus::Indeterminate).unwrap(),
        json!({"status":"indeterminate"})
    );
}

#[test]
fn current_requires_a_complete_list_and_a_confirmed_same_track_platform_release() {
    let win = |v| release(v, &[name(v, "windows-standard")]);
    let old = || win("2.0.0-beta.9");
    let mut draft = win("2.0.0-beta.12");
    draft.draft = true;
    let mut malformed = win("2.0.0-beta.11");
    malformed.tag_name = "not-a-version".into();
    for rows in [
        vec![],
        vec![draft],
        vec![malformed],
        vec![win("1.0.19")],
        vec![release(
            "2.0.0-beta.11",
            &[name("2.0.0-beta.11", "linux-deb")],
        )],
    ] {
        assert_eq!(
            select(rows, Channel::Beta, Platform::Windows, true).0,
            ReleaseStatus::Indeterminate
        );
    }
    assert_eq!(
        select(vec![old()], Channel::Beta, Platform::Windows, false).0,
        ReleaseStatus::Indeterminate
    );
    assert_eq!(
        select(vec![old()], Channel::Stable, Platform::Windows, true).0,
        ReleaseStatus::Indeterminate
    );
    for matching in [old(), win(INSTALLED)] {
        assert_eq!(
            select(vec![matching], Channel::Beta, Platform::Windows, true).0,
            ReleaseStatus::Current {
                version: INSTALLED.into()
            }
        );
    }
    for (tag, flag) in [("2.0.0-beta.11", false), ("2.0.1", true)] {
        let mut mismatch = win(tag);
        mismatch.prerelease = flag;
        assert_eq!(
            select(
                vec![old(), mismatch],
                Channel::Beta,
                Platform::Windows,
                true
            )
            .0,
            ReleaseStatus::Indeterminate
        );
    }
}

#[tokio::test]
async fn scans_past_latest_and_honors_page_and_count_limits() {
    let installed = version(INSTALLED);
    let mut visited = vec![];
    let (status, candidate) = scan_pages(&installed, Channel::Beta, Platform::LinuxDeb, |page| {
        visited.push(page);
        let rows = if page == 1 {
            (0..PAGE_SIZE).map(|_| release("1.0.18", &[])).collect()
        } else {
            vec![release(
                "2.0.0-beta.11",
                &[name("2.0.0-beta.11", "linux-deb")],
            )]
        };
        std::future::ready(Ok((rows, page == 1)))
    })
    .await
    .unwrap();
    assert_eq!(visited, vec![1, 2]);
    assert!(matches!(status, ReleaseStatus::Available { .. }));
    assert_eq!(candidate.unwrap().tag, "v2.0.0-beta.11");
    let mut last_page = 0;
    let (status, candidate) = scan_pages(&installed, Channel::Beta, Platform::LinuxDeb, |page| {
        last_page = page;
        std::future::ready(Ok((vec![], true)))
    })
    .await
    .unwrap();
    assert_eq!(last_page, MAX_PAGES);
    assert_eq!(status, ReleaseStatus::Indeterminate);
    assert!(candidate.is_none());
    let result = scan_pages(&installed, Channel::Beta, Platform::Windows, |_| {
        std::future::ready(Ok((
            (0..=PAGE_SIZE).map(|_| release("2.0.0", &[])).collect(),
            false,
        )))
    })
    .await;
    assert!(result.is_err());
    let result = scan_pages(&installed, Channel::Beta, Platform::Windows, |_| {
        std::future::ready(Err("503".to_string()))
    })
    .await;
    assert!(result.is_err());
}

#[test]
fn cached_link_is_invalidated_before_retry_and_stays_unavailable_on_failure() {
    let state = OfficialReleases::default();
    assert!(state.selected_page().is_err());
    let mut check = state.begin_check().unwrap();
    assert!(state.selected_page().is_err());
    assert!(state.begin_check().is_err());
    *check = Some(Candidate {
        tag: "v2.1.0".into(),
        version: version("2.1.0"),
    });
    drop(check);
    assert_eq!(
        state.selected_page().unwrap(),
        "https://github.com/Auto-Plugin/milkup/releases/tag/v2.1.0"
    );
    let failed_retry = state.begin_check().unwrap();
    assert!(failed_retry.is_none());
    drop(failed_retry);
    assert!(state.selected_page().is_err());
}

#[tokio::test]
async fn exactly_four_full_pages_can_confirm_current_when_github_marks_the_final_page() {
    let installed = version(INSTALLED);
    let mut visited = Vec::new();
    let (status, target) = scan_pages(&installed, Channel::Beta, Platform::Windows, |page| {
        visited.push(page);
        let rows: Vec<_> = (0..PAGE_SIZE).map(|i| {
            let v = format!("2.0.0-alpha.{}",(page-1)*PAGE_SIZE+i);
            release(&v, &[name(&v, "windows-standard")])
        }).collect();
        let mut headers = header::HeaderMap::new();
        let link = if page == MAX_PAGES {
            format!("<{RELEASES_API}?page=3&per_page=25>; rel=\"prev\", <{RELEASES_API}?page=1&per_page=25>; rel=\"first\"")
        } else { format!("<{RELEASES_API}?page={}&per_page=25>; rel=\"next\"",page+1) };
        headers.insert(header::LINK,header::HeaderValue::from_str(&link).unwrap());
        let more = has_more_pages(&headers,page,rows.len());
        std::future::ready(Ok((rows,more)))
    })
    .await
    .unwrap();
    assert_eq!(visited, [1, 2, 3, 4]);
    assert_eq!(
        status,
        ReleaseStatus::Current {
            version: INSTALLED.into()
        }
    );
    assert!(target.is_none());
}

#[test]
fn full_last_page_requires_an_explicit_consistent_link_to_the_official_list() {
    let named = "https://api.github.com/repos/Auto-Plugin/milkup/releases";
    let numbered = "https://api.github.com/repositories/1020659125/releases";
    let previous = format!("<{numbered}?page=3&per_page=25>; rel=\"prev\"");
    let first = format!("<{numbered}?page=1&per_page=25>; rel=\"first\"");
    let last = format!("<{named}?per_page=25&page=4>; rel=\"last\"");
    let next = format!("<{named}?page=5&per_page=25>; rel=\"next\"");
    let more = |links: &[&str], count: usize| {
        let mut headers = header::HeaderMap::new();
        for link in links {
            headers.append(header::LINK, header::HeaderValue::from_str(link).unwrap());
        }
        has_more_pages(&headers, MAX_PAGES, count)
    };
    assert!(!more(&[&format!("{previous}, {first}")], PAGE_SIZE));
    assert!(!more(&[&last], PAGE_SIZE));
    assert!(more(&[&previous, &next], PAGE_SIZE));
    assert!(more(&[&previous, &next], 1));
    assert!(more(&[&previous, "malformed"], 1));
    assert!(more(&[&first], PAGE_SIZE));
    assert!(more(&[&previous.replace("page=3", "page=5")], PAGE_SIZE));
    assert!(more(
        &[&previous.replace("per_page=25", "per_page=50")],
        PAGE_SIZE
    ));
    assert!(more(
        &[&previous.replace("api.github.com", "unrelated.invalid")],
        PAGE_SIZE
    ));
    assert!(more(&[&previous.replace("1020659125", "123")], PAGE_SIZE));
    assert!(more(&[], PAGE_SIZE));
    assert!(!more(&[], PAGE_SIZE - 1));
}

#[test]
fn release_title_or_url_cannot_supply_a_version_or_an_open_target() {
    for (platform, variant) in [
        (Platform::Windows, "windows-standard"),
        (Platform::LinuxDeb, "linux-deb"),
    ] {
        let v = "2.0.0-beta.11";
        for title in [
            serde_json::Value::Null,
            json!("v9.0.0"),
            json!("https://unrelated.invalid/"),
        ] {
            let mut record = json!({
                "name":title,"tag_name":format!("v{v}"),"html_url":"https://unrelated.invalid/",
                "draft":false,"prerelease":true,
                "assets":[{"name":name(v,variant),"state":"uploaded","size":1,"browser_download_url":"https://unrelated.invalid/"}]
            });
            let (status, target) = select(
                vec![serde_json::from_value(record.clone()).unwrap()],
                Channel::Beta,
                platform,
                true,
            );
            assert_eq!(status, ReleaseStatus::Available { version: v.into() });
            assert_eq!(
                target.unwrap().official_page(),
                "https://github.com/Auto-Plugin/milkup/releases/tag/v2.0.0-beta.11"
            );
            record["name"] = json!(v);
            record["tag_name"] = json!("not-semver/../../elsewhere");
            let (status, target) = select(
                vec![serde_json::from_value(record).unwrap()],
                Channel::Beta,
                platform,
                true,
            );
            assert_eq!(status, ReleaseStatus::Indeterminate);
            assert!(target.is_none());
        }
    }
}

#[test]
fn oversized_installers_cannot_authorize_a_page_or_confirm_current() {
    let newer = "2.0.1";
    let max = 512 * 1024 * 1024;
    for (platform, variant) in [
        (Platform::Windows, "windows-standard"),
        (Platform::Windows, "windows-offline"),
        (Platform::LinuxDeb, "linux-deb"),
    ] {
        let rows = |size| {
            let mut next = release(newer, &[name(newer, variant)]);
            next.assets[0].size = size;
            vec![release(INSTALLED, &[name(INSTALLED, variant)]), next]
        };
        let (status, target) = select(rows(max + 1), Channel::Beta, platform, true);
        assert_eq!(status, ReleaseStatus::Indeterminate);
        assert!(target.is_none());
        let (_, target) = select(rows(max), Channel::Beta, platform, true);
        assert_eq!(target.unwrap().tag, "v2.0.1");
    }
}

#[test]
fn mistagged_newer_packages_prevent_a_false_current_without_authorizing_a_page() {
    for (platform, variant) in [
        (Platform::Windows, "windows-offline"),
        (Platform::LinuxDeb, "linux-deb"),
    ] {
        for tag in ["v2.0.x", "v2.0.0-beta.9"] {
            let known = release(INSTALLED, &[name(INSTALLED, variant)]);
            let mut row = release("2.0.1", &[name("2.0.1", variant)]);
            row.tag_name = tag.into();
            let (status, target) = select(vec![known, row], Channel::Beta, platform, true);
            assert_eq!(status, ReleaseStatus::Indeterminate, "{tag}");
            assert!(target.is_none());
        }
    }
}

#[test]
fn only_supported_x64_packages_are_eligible_for_their_own_platform() {
    assert!(matches!(
        Platform::for_build("windows", "x86_64", Some(BundleType::Nsis)),
        Some(Platform::Windows)
    ));
    assert!(matches!(
        Platform::for_build("linux", "x86_64", Some(BundleType::Deb)),
        Some(Platform::LinuxDeb)
    ));
    for bundle in [Some(BundleType::Rpm), Some(BundleType::AppImage), None] {
        assert!(Platform::for_build("linux", "x86_64", bundle).is_none());
    }
    assert!(Platform::for_build("linux", "aarch64", Some(BundleType::Deb)).is_none());
    assert!(Platform::for_build("windows", "aarch64", Some(BundleType::Nsis)).is_none());
}

#[tokio::test]
async fn rejects_redirects_http_errors_and_invalid_or_oversized_pages() {
    let response = |status: u16, bytes: Vec<u8>| {
        tauri::http::Response::builder()
            .status(status)
            .header(header::LOCATION, "https://unrelated.invalid/")
            .body(bytes)
            .unwrap()
            .into()
    };
    for status in [301, 302, 403, 429, 503] {
        assert_eq!(
            decode_page(response(status, b"[]".to_vec()), 1).await.err(),
            Some(format!("GitHub Releases HTTP {status}"))
        );
    }
    for body in ["", "{}", "[{}]", "[", "[null]"] {
        assert_eq!(
            decode_page(response(200, body.as_bytes().to_vec()), 1)
                .await
                .err(),
            Some("Invalid GitHub release list".into())
        );
    }
    let mut bytes = b"[]".to_vec();
    bytes.resize(MAX_PAGE_BYTES, b' ');
    let (rows, more) = decode_page(response(200, bytes.clone()), 1).await.unwrap();
    assert!(rows.is_empty() && !more);
    bytes.push(b' ');
    assert_eq!(
        decode_page(response(200, bytes), 1).await.err(),
        Some("GitHub release list too large".into())
    );
}

#[tokio::test]
async fn a_later_page_failure_does_not_expose_a_partial_candidate() {
    let result = scan_pages(
        &version(INSTALLED),
        Channel::Beta,
        Platform::LinuxDeb,
        |page| {
            let builder = tauri::http::Response::builder();
            let response = if page == 1 {
                let row = json!({
                    "tag_name": "v2.0.1", "draft": false, "prerelease": false,
                    "assets": [{"name": name("2.0.1", "linux-deb"), "size": 100, "state": "uploaded"}]
                });
                let link = format!("<{RELEASES_API}?page=2&per_page=25>; rel=\"next\"");
                builder.header(header::LINK, link).body(json!([row]).to_string())
            } else {
                builder.status(429).body(String::new())
            }
            .unwrap();
            decode_page(response.into(), page)
        },
    )
    .await;
    assert_eq!(result.unwrap_err(), "GitHub Releases HTTP 429");
}
