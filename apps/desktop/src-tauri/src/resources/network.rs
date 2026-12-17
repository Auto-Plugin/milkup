//! Network I/O stays in the desktop host. A plugin receives neither credentials
//! nor response payloads. Uploads use one approved source per request.
use super::*;
use reqwest::{header, Client, Method, Url};
use serde_json::{Map, Value};
use std::net::{IpAddr, ToSocketAddrs};

const MAX_RESPONSE: usize = 1024 * 1024;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Upload {
    endpoint: String,
    method: String,
    body_type: String,
    file_field: String,
    headers: HashMap<String, String>,
    extra_body: Map<String, Value>,
    response_url_path: String,
}

fn public_address(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && matches!(b, 18 | 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99))))
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            (0x2000..0x4000).contains(&a)
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
                && a != 0x2002
        }
    }
}

fn https_url(raw: &str) -> Result<Url> {
    if raw.len() > 4096
        || raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err("Invalid image URL".into());
    }
    let url = Url::parse(raw).map_err(|_| "Invalid image URL")?;
    let host = url.host_str().ok_or("Image URL needs a host")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        || host.ends_with(".local")
        || host.contains(['[', ']'])
        || host.parse::<IpAddr>().is_ok_and(|ip| !public_address(ip))
    {
        return Err("A public HTTPS image URL without credentials is required".into());
    }
    Ok(url)
}

// Pin the checked DNS result for this request. No proxy, redirects, cookies,
// client-supplied Host, or credentials from another origin are inherited.
async fn client(url: &Url) -> Result<Client> {
    let host = url.host_str().ok_or("Image URL needs a host")?;
    let port = url
        .port_or_known_default()
        .ok_or("Invalid image URL port")?;
    let name = host.to_owned();
    let addresses = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || {
            (name.as_str(), port)
                .to_socket_addrs()
                .map(|addresses| addresses.take(32).collect::<Vec<_>>())
        }),
    )
    .await
    .map_err(|_| "Address lookup timed out")?
    .map_err(|_| "Image host unavailable")?
    .map_err(|_| "Image host unavailable")?;
    if addresses.is_empty() || !addresses.iter().all(|address| public_address(address.ip())) {
        return Err("A public image host is required".into());
    }
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "Image client unavailable".into())
}

async fn response_bytes(request: reqwest::RequestBuilder, max: usize) -> Result<Vec<u8>> {
    let mut response = request.send().await.map_err(|_| "Image request failed")?;
    if !response.status().is_success() || response.content_length().is_some_and(|n| n > max as u64)
    {
        return Err("Image request rejected or too large".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Invalid image response")?
    {
        if chunk.len() > max - bytes.len() {
            return Err("Image response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn resources_fetch_image(url: String) -> Result<ResolvedImage> {
    let url = https_url(&url)?;
    let request = client(&url).await?.get(url).header(
        header::ACCEPT,
        "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/svg+xml",
    );
    let data = response_bytes(request, MAX_IMAGE_BYTES).await?;
    resolve_bitmap(data)
}

fn field(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && !key.chars().any(|c| c.is_control() || c == '"' || c == '\\')
}

fn upload_body(config: &Upload, file: &ClipboardImage, mime: &str) -> Result<(String, Vec<u8>)> {
    if !field(&config.file_field)
        || config.extra_body.contains_key(&config.file_field)
        || config.extra_body.len() > 64
        || config.extra_body.keys().any(|key| !field(key))
        || serde_json::to_vec(&config.extra_body).map_err(error)?.len() > 65536
    {
        return Err("Invalid upload fields".into());
    }
    match config.body_type.as_str() {
        "application/json" => {
            let mut body = config.extra_body.clone();
            body.insert(
                config.file_field.clone(),
                Value::String(STANDARD.encode(&file.data)),
            );
            Ok((
                config.body_type.clone(),
                serde_json::to_vec(&body).map_err(error)?,
            ))
        }
        "multipart/form-data" => {
            let id = token("boundary")?;
            let boundary = &id[..id.len().min(64)];
            let mut body = Vec::new();
            let name: String = file
                .name
                .chars()
                .filter(|c| !c.is_control() && !matches!(c, '"' | '\\' | '/'))
                .take(120)
                .collect();
            let name = if name.is_empty() { "image" } else { &name };
            write!(body, "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n", config.file_field).map_err(error)?;
            body.extend_from_slice(&file.data);
            for (k, v) in &config.extra_body {
                let text = v
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string());
                write!(body, "\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{text}").map_err(error)?;
            }
            write!(body, "\r\n--{boundary}--\r\n").map_err(error)?;
            Ok((format!("multipart/form-data; boundary={boundary}"), body))
        }
        _ => Err("Choose multipart/form-data or JSON for image uploads".into()),
    }
}

fn upload_headers(input: &HashMap<String, String>) -> Result<header::HeaderMap> {
    let mut headers = header::HeaderMap::new();
    if input.len() > 32 {
        return Err("Too many upload headers".into());
    }
    for (key, value) in input {
        let name =
            header::HeaderName::from_bytes(key.as_bytes()).map_err(|_| "Invalid upload header")?;
        if matches!(
            name.as_str(),
            "content-type"
                | "content-length"
                | "host"
                | "connection"
                | "transfer-encoding"
                | "proxy-authorization"
                | "proxy-connection"
                | "te"
                | "trailer"
                | "upgrade"
                | "cookie"
                | "referer"
                | "origin"
        ) || headers.contains_key(&name)
            || value.len() > 8192
        {
            return Err("Reserved or invalid upload header".into());
        }
        let mut value =
            header::HeaderValue::from_str(value).map_err(|_| "Invalid upload header")?;
        value.set_sensitive(true);
        headers.insert(name, value);
    }
    Ok(headers)
}

fn response_url(bytes: &[u8], path: &str) -> Result<String> {
    let invalid = "No public HTTPS image URL at the configured response path";
    let mut current: Value = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    if path.len() > 256 || path.split('.').count() > 16 {
        return Err(invalid.into());
    }
    for key in path.split('.') {
        if !field(key) {
            return Err(invalid.into());
        }
        current = match current {
            Value::Object(mut obj) => obj.remove(key).ok_or(invalid)?,
            Value::Array(mut items) => items
                .get_mut(key.parse::<usize>().map_err(|_| invalid)?)
                .ok_or(invalid)?
                .take(),
            _ => return Err(invalid.into()),
        };
    }
    let url = https_url(current.as_str().ok_or(invalid)?)?;
    Ok(url.as_str().replace('(', "%28").replace(')', "%29"))
}

#[tauri::command]
pub(crate) async fn resources_upload_image(
    document_id: String,
    source_id: String,
    config: Upload,
) -> Result<PreparedAsset> {
    let url = https_url(&config.endpoint)?;
    let method = match config.method.as_str() {
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        _ => return Err("Invalid upload method".into()),
    };
    let headers = upload_headers(&config.headers)?;
    let source = take_source(&document_id, &source_id)?;
    let (image, _) = validate_image(&source.image.data)?;
    let (content_type, body) = upload_body(&config, &source.image, image.mime_type)?;
    let request = client(&url)
        .await?
        .request(method, url)
        .headers(headers)
        .header(header::CONTENT_TYPE, content_type)
        .body(body);
    let bytes = response_bytes(request, MAX_RESPONSE).await?;
    let relative_path = response_url(&bytes, &config.response_url_path)?;
    Ok(PreparedAsset {
        id: token("asset")?,
        relative_path,
        image,
        original_name: source.image.name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Upload {
        Upload {
            endpoint: "https://upload.example.test/api".into(),
            method: "PUT".into(),
            body_type: "multipart/form-data".into(),
            file_field: "picture".into(),
            headers: HashMap::new(),
            extra_body: serde_json::from_str(r#"{"tag":"图例","public":false}"#).unwrap(),
            response_url_path: "data.files.0.url".into(),
        }
    }

    #[test]
    fn multipart_contains_bytes_and_json_body_contains_base64_and_typed_fields() {
        let image = ClipboardImage {
            name: "screenshot.png".into(),
            data: vec![0xff, 0x26, 0x1e, 0x30],
        };
        let mut upload = config();
        let (mime, body) = upload_body(&upload, &image, "image/png").unwrap();
        let boundary = mime.strip_prefix("multipart/form-data; boundary=").unwrap();
        assert!(body.ends_with(format!("--{boundary}--\r\n").as_bytes()));
        assert!(body.windows(4).any(|v| v == image.data.as_slice()));
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"picture\"; filename=\"screenshot.png\""));
        assert!(text.contains("Content-Type: image/png\r\n\r\n"));
        assert!(text.contains("name=\"tag\"\r\n\r\n图例"));
        upload.body_type = "application/json".into();
        let (mime, bytes) = upload_body(&upload, &image, "image/png").unwrap();
        let data: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(mime, "application/json");
        assert_eq!(data["picture"], STANDARD.encode(&image.data));
        assert_eq!(data["tag"], "图例");
        assert_eq!(data["public"], false);
        upload.file_field = "tag".into();
        assert!(upload_body(&upload, &image, "image/png").is_err());
    }

    #[test]
    fn accepts_nested_image_url_and_refuses_untrusted_targets_or_headers() {
        let result =
            br#"{"data":{"files":[{"url":"https://img.example.test/cat(2).png?width=70"}]}}"#;
        assert_eq!(
            response_url(result, &config().response_url_path).unwrap(),
            "https://img.example.test/cat%282%29.png?width=70"
        );
        for key in ["data.url", "", "data.files.0", "data.files.2.url"] {
            assert!(response_url(result, key).is_err());
        }
        for raw in [
            "http://example.test/",
            "data:image/png;base64,abcd",
            "file:///tmp/x.png",
            "https://localhost/a",
            "https://127.0.0.1",
            "https://user@site.test/a",
            "https://169.254.169.254",
            "https://[::1]",
            "https://192.168.1.5/a",
            "https://10.0.0.1/a",
        ] {
            assert!(https_url(raw).is_err(), "{raw}");
        }
        for address in [
            "::1",
            "::ffff:10.0.0.1",
            "fe80::1",
            "fc00::1",
            "100.64.0.1",
            "127.0.0.1",
            "0.0.0.0",
        ] {
            assert!(!public_address(address.parse().unwrap()));
        }
        for name in [
            "Content-Type",
            "Host",
            "Content-Length",
            "Cookie",
            "Connection",
            "Proxy-Authorization",
        ] {
            assert!(upload_headers(&HashMap::from([(name.into(), "x".into())])).is_err());
        }
        assert!(upload_headers(&HashMap::from([(
            "Authorization".into(),
            "test-value".into()
        )]))
        .unwrap()
        .get(header::AUTHORIZATION)
        .unwrap()
        .is_sensitive());
    }
}
