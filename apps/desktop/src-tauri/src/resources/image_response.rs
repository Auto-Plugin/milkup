//! Use the same binary reply for document, remote and workspace image reads.
use super::{ResolvedImage, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_PIXELS};
use std::io::{Error, ErrorKind};
use tauri::ipc::{InvokeResponseBody, IpcResponse, Response};

impl IpcResponse for ResolvedImage {
    fn body(self) -> tauri::Result<InvokeResponseBody> {
        let mut bytes = self.data;
        let len = bytes.len();
        let (width, height) = (self.image.width, self.image.height);
        let invalid = || Error::new(ErrorKind::InvalidData, "Invalid image response");
        if len == 0
            || len > MAX_IMAGE_BYTES
            || !(1..=MAX_IMAGE_EDGE).contains(&width)
            || !(1..=MAX_IMAGE_EDGE).contains(&height)
            || u64::from(width) * u64::from(height) > MAX_PIXELS
        {
            return Err(invalid().into());
        }
        let kind = match self.image.mime_type {
            "image/png" => 1,
            "image/jpeg" => 2,
            "image/webp" => 3,
            "image/gif" => 4,
            "image/bmp" => 5,
            _ => return Err(invalid().into()),
        };
        // Append to the validated allocation. inline-image.ts reads this 16-byte
        // trailer as "MI", version, format, then little-endian u32 width, height, size.
        bytes.reserve_exact(16);
        bytes.extend_from_slice(&[b'M', b'I', 1, kind]);
        bytes.extend_from_slice(&width.to_le_bytes());
        bytes.extend_from_slice(&height.to_le_bytes());
        bytes.extend_from_slice(&(len as u32).to_le_bytes());
        Response::new(bytes).body()
    }
}

#[cfg(test)]
mod tests {
    use super::super::ImageMetadata;
    use super::*;

    fn fixture(mime_type: &'static str, width: u32, height: u32, data: Vec<u8>) -> ResolvedImage {
        ResolvedImage {
            data,
            image: ImageMetadata {
                mime_type,
                width,
                height,
            },
        }
    }

    #[test]
    fn image_replies_are_binary_and_preserve_every_byte() {
        for (mime, code) in [
            ("image/png", 1),
            ("image/jpeg", 2),
            ("image/webp", 3),
            ("image/gif", 4),
            ("image/bmp", 5),
        ] {
            let data = (0..=255u8).collect::<Vec<_>>().repeat(256);
            let reply = fixture(mime, 640, 480, data.clone()).body().unwrap();
            let InvokeResponseBody::Raw(frame) = reply else {
                panic!("expected a binary Tauri response")
            };
            let (payload, trailer) = frame.split_at(data.len());
            assert_eq!(payload, data);
            assert_eq!(
                trailer,
                &[77, 73, 1, code, 128, 2, 0, 0, 224, 1, 0, 0, 0, 0, 1, 0]
            );
        }
    }

    #[test]
    fn image_replies_only_accept_bounded_rasters() {
        for (mime, width, height, size) in [
            ("image/svg+xml", 1, 1, 1),
            ("text/html", 1, 1, 1),
            ("image/png", 1, 1, 0),
            ("image/png", 0, 1, 1),
            ("image/png", 1, 0, 1),
            ("image/png", 16385, 1, 1),
            ("image/png", 1, 16385, 1),
            ("image/png", 8000, 5001, 1),
            ("image/png", 1, 1, MAX_IMAGE_BYTES + 1),
        ] {
            assert!(fixture(mime, width, height, vec![0; size]).body().is_err());
        }
    }
}
