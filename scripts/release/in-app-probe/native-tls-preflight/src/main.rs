use base64::{engine::general_purpose::STANDARD, Engine as _};
use minisign_verify::{PublicKey, Signature};
use serde_json::Value;
use std::{error::Error as _, fs, time::Duration};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args.next().unwrap();
    let metadata = fs::symlink_metadata(&fixture_path).unwrap();
    assert!(metadata.file_type().is_file() && (1..=16384).contains(&metadata.len()));
    let config = fs::read(fixture_path).unwrap();
    assert_eq!(config.len() as u64, metadata.len());
    let fixture: Value = serde_json::from_slice(&config).unwrap();
    let action = args.next().unwrap();
    assert!(args.next().is_none());
    let uri = reqwest::Url::parse(fixture["channel"]["endpoints"][0].as_str().unwrap()).unwrap();
    assert_eq!(uri.scheme(), "https");
    assert_eq!(uri.host_str(), Some("127.0.0.1"));
    assert!(uri.port().is_some());
    assert_eq!(uri.path(), "/manifest.json");
    assert!(uri.username().is_empty() && uri.password().is_none() && uri.query().is_none() && uri.fragment().is_none());
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let cert = reqwest::Certificate::from_pem(fixture["certificatePem"].as_str().unwrap().as_bytes()).unwrap();
    let client = reqwest::ClientBuilder::new()
        .user_agent("tauri-plugin-updater/2.10.1")
        .timeout(Duration::from_secs(8))
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .tls_certs_only(if action == "untrusted-root" { vec![] } else { vec![cert] })
        .build()
        .unwrap();
    let response = client.get(uri).header("accept", "application/json").send().await;
    if action == "ca-as-leaf-rejection" {
        let error = response.unwrap_err();
        let mut cause = error.source();
        let mut rejected = false;
        while let Some(e) = cause {
            if let Some(rustls::Error::InvalidCertificate(rustls::CertificateError::Other(inner))) = e.downcast_ref::<rustls::Error>() {
                rejected = inner.0.to_string().contains("CaUsedAsEndEntity");
            }
            let message = format!("{e:?}");
            if message.contains("CaUsedAsEndEntity") { rejected = true; }
            cause = e.source();
        }
        assert!(rejected,"expected Rustls CA-as-end-entity refusal: {error:?}");
        println!("ca-leaf-rejected-before-http");
        return;
    }
    if action == "untrusted-root" {
        let error = response.unwrap_err();
        assert!(format!("{error:?}").contains("UnknownIssuer"));
        println!("unknown-root-rejected-before-http");
        return;
    }
    assert!(["wrong-authority","valid-authority"].contains(&action.as_str()));
    let mut response = response.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.unwrap() {
        assert!(bytes.len() + chunk.len() <= 256 * 1024);
        bytes.extend_from_slice(&chunk);
    }
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    let payload = STANDARD.decode(envelope["payload"].as_str().unwrap()).unwrap();
    let sig = STANDARD.decode(envelope["signature"].as_str().unwrap()).unwrap();
    let public_key = STANDARD.decode(fixture["channel"]["publicKey"].as_str().unwrap()).unwrap();
    let public_key = PublicKey::decode(std::str::from_utf8(&public_key).unwrap()).unwrap();
    let signature = Signature::decode(std::str::from_utf8(&sig).unwrap()).unwrap();
    let signature = public_key.verify(&payload, &signature, true);
    if action == "wrong-authority" {
        assert!(signature.is_err());
        println!("https-reached-wrong-minisign-rejected");
    } else {
        signature.unwrap();
        let payload: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(payload["schema"], 1);
        assert_eq!(payload["product"], "milkup-desktop");
        assert_eq!(payload["channel"], "beta");
        assert_eq!(payload["release"]["version"], "2.0.0-beta.11");
        println!("https-reached-valid-minisign-accepted");
    }
}
