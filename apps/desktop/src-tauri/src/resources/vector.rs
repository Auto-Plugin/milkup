//! Render static SVG on the native side. Never put XML, external references,
//! embedded documents or a caller-provided MIME type into a WebView.
use super::*;
use image::ImageEncoder;
use resvg::{tiny_skia, usvg};
use std::sync::LazyLock;

pub(super) fn candidate(bytes: &[u8]) -> bool {
    bytes
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(bytes)
        .trim_ascii_start()
        .starts_with(b"<")
}

fn parse(bytes: &[u8]) -> Result<usvg::Tree> {
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("SVG exceeds the 2 MiB limit".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "SVG must use UTF-8")?;
    let xml = usvg::roxmltree::Document::parse_with_options(
        text,
        usvg::roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: 50_000,
            ..Default::default()
        },
    )
    .map_err(|_| "Invalid SVG")?;
    let root = xml.root_element();
    if !root.has_tag_name(("http://www.w3.org/2000/svg", "svg")) {
        return Err("Expected an SVG root".into());
    }
    for node in xml.descendants() {
        if node.is_pi() {
            return Err("SVG processing instructions are not supported".into());
        }
        if !node.is_element() {
            continue;
        }
        let tag = node.tag_name().name();
        if matches!(
            tag.to_ascii_lowercase().as_str(),
            "script"
                | "foreignobject"
                | "iframe"
                | "object"
                | "image"
                | "feimage"
                | "animate"
                | "animatetransform"
                | "animatemotion"
                | "set"
                | "discard"
                | "feturbulence"
                | "audio"
                | "video"
                | "embed"
        ) || node.attributes().any(|a| {
            let key = a.name().to_ascii_lowercase();
            key.starts_with("on")
                || ((key == "href" || key == "src") && !a.value().trim_start().starts_with('#'))
        }) {
            return Err("Only static SVG without external resources is supported".into());
        }
    }
    static FONTS: LazyLock<usvg::FontdbResolver> = LazyLock::new(|| {
        usvg::FontdbResolver::new(|| {
            let mut fonts = usvg::fontdb::Database::new();
            fonts.load_system_fonts();
            fonts
        })
    });
    let resolvers = usvg::Resolvers {
        font: &*FONTS,
        image_href: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _, _| None),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let options = usvg::Options {
        max_depth: 64,
        ..Default::default()
    };
    let tree =
        usvg::Tree::from_xmltree(&xml, &options, &resolvers).map_err(|_| "Cannot render SVG")?;
    let size = tree.size();
    if size.width() > 8192.0
        || size.height() > 8192.0
        || size.width() * size.height() > 16_000_000.0
    {
        return Err("SVG exceeds the pixel limit".into());
    }
    Ok(tree)
}

pub(super) fn metadata(bytes: &[u8]) -> Result<ImageMetadata> {
    let size = parse(bytes)?.size().to_int_size();
    Ok(ImageMetadata {
        mime_type: "image/svg+xml",
        width: size.width(),
        height: size.height(),
    })
}

pub(super) fn rasterize(bytes: &[u8]) -> Result<ResolvedImage> {
    let tree = parse(bytes)?;
    let size = tree.size().to_int_size();
    let (width, height) = (size.width(), size.height());
    let mut pixmap = tiny_skia::Pixmap::new(width, height).ok_or("Invalid SVG size")?;
    resvg::render(
        &tree,
        tiny_skia::Transform::identity(),
        &mut pixmap.as_mut(),
    );
    let mut data = Vec::new();
    image::codecs::png::PngEncoder::new(&mut data)
        .write_image(
            &pixmap.take_demultiplied(),
            width,
            height,
            image::ExtendedColorType::Rgba8,
        )
        .map_err(error)?;
    if data.len() > MAX_IMAGE_BYTES {
        return Err("Rendered PNG exceeds the image limit".into());
    }
    Ok(ResolvedImage {
        data,
        image: ImageMetadata {
            mime_type: "image/png",
            width,
            height,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const ICON: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect x="1" y="1" width="12" height="12" fill="#ff0000"/></svg>"##;
    #[test]
    fn original_static_vector_is_preserved_but_only_validated_png_is_displayed() {
        let (original, extension) = validate_image(ICON).unwrap();
        assert_eq!(original.mime_type, "image/svg+xml");
        assert_eq!(extension, "svg");
        let image = resolve_bitmap(ICON.to_vec()).unwrap();
        assert_eq!(image.image.mime_type, "image/png");
        let pixels = image::load_from_memory(&image.data).unwrap().into_rgba8();
        assert_eq!(pixels.dimensions(), (40, 30));
        assert_eq!(pixels.get_pixel(2, 2).0, [255, 0, 0, 255]);
        assert_eq!(pixels.get_pixel(19, 19).0, [0, 0, 0, 0]);
        let embedded = format!("data:image/svg+xml;base64,{}", STANDARD.encode(ICON));
        assert_eq!(
            resources_resolve_image("draft".into(), embedded)
                .unwrap()
                .data,
            image.data
        );
    }
    #[test]
    fn no_scripts_external_references_or_unbounded_vectors() {
        for content in [
            r#"<script>run()</script>"#,
            r#"<g onload="run()"/>"#,
            r#"<image href="file:///tmp/secret"/>"#,
            r#"<use href="https://example.test/other"/>"#,
            "<foreignObject/>",
            "<feImage/>",
        ] {
            let document = format!(
                r#"<svg width="50" height="50" xmlns="http://www.w3.org/2000/svg">{content}</svg>"#
            );
            assert!(resolve_bitmap(document.as_bytes().to_vec()).is_err());
        }
        assert!(rasterize(
            br#"<svg width="8000" height="8000" xmlns="http://www.w3.org/2000/svg"/>"#
        )
        .is_err());
        assert!(rasterize(
            br#"<!DOCTYPE svg [<!ENTITY x "test">]><svg xmlns="http://www.w3.org/2000/svg"/>"#
        )
        .is_err());
    }
}
