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
    assert!(!page_complete(PAGE_SIZE, false));
    assert!(!page_complete(1, true));
    for v in ["2.0.0-beta.99", "2.0.0-beta.100", "2.0.0-beta.11"] {
        selection.observe(
            release(v, &[name(v, "windows-standard")]),
            &installed,
            Channel::Beta,
            Platform::Windows,
        );
    }
    assert!(page_complete(3, false));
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
        assert!(Platform::Windows.matches(&name(v, variant), &version(v)));
        assert!(!Platform::LinuxDeb.matches(&name(v, variant), &version(v)));
    }
    assert!(Platform::LinuxDeb.matches(&name(v, "linux-deb"), &version(v)));
    assert!(!Platform::Windows.matches(&name(v, "linux-deb"), &version(v)));
    for filename in [
        name("2.0.0-beta.12", "windows-standard"),
        name(v, "windows-arm64"),
        name(v, "windows-standard").replace(SHA, "abcdef123"),
        name(v, "windows-standard") + ".sig",
        format!("other-{v}-windows-standard-{SHA}.exe"),
        format!("milkup-{v}-windows-standard-{SHA}Z.exe"),
    ] {
        assert!(
            !Platform::Windows.matches(&filename, &version(v)),
            "{filename}"
        );
    }
    assert!(!Platform::LinuxDeb.matches("milkup_2.0.0_arm64.deb", &version(v)));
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
