use std::{
    fs::File,
    io::{Read, Seek, Write},
    os::fd::AsRawFd,
    process::{Command, Stdio},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use rustix::fs::{fcntl_add_seals, memfd_create, MemfdFlags, SealFlags};
use tauri::utils::{config::BundleType, platform::bundle_type};
use tauri_plugin_updater::Update;

use super::{ReleaseChannel, CHANNEL_CONFIG};

pub(super) enum SystemPackage {
    Deb,
    Rpm,
}

pub(super) enum InstallExit {
    Installed,
    Cancelled(Vec<u8>),
}

impl SystemPackage {
    pub(super) fn current() -> Option<Self> {
        match bundle_type()? {
            BundleType::Deb => Some(Self::Deb),
            BundleType::Rpm => Some(Self::Rpm),
            _ => None,
        }
    }

    pub(super) fn install(
        self,
        update: &Update,
        mut bytes: Vec<u8>,
    ) -> Result<InstallExit, String> {
        let (name, program, argument) = match self {
            Self::Deb => ("milkup-update.deb", "/usr/bin/dpkg", "-i"),
            Self::Rpm => ("milkup-update.rpm", "/usr/bin/rpm", "-U"),
        };
        // pkexec may wait for the desktop agent. Keep the exact package pinned
        // until the package manager exits, including while it reopens the file.
        let fd = memfd_create(name, MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING)
            .map_err(|error| format!("创建更新包文件失败：{error}"))?;
        let mut file = File::from(fd);
        file.write_all(&bytes)
            .map_err(|error| format!("写入更新包失败：{error}"))?;
        fcntl_add_seals(
            &file,
            SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL,
        )
        .map_err(|error| format!("锁定更新包失败：{error}"))?;

        // Verify the sealed file, reusing the download buffer. A path, a key and
        // installer arguments are never supplied by the frontend.
        if file.metadata().map_err(|error| error.to_string())?.len() != bytes.len() as u64 {
            return Err("更新包长度已改变".into());
        }
        file.rewind()
            .and_then(|_| file.read_exact(&mut bytes))
            .map_err(|error| format!("读取更新包失败：{error}"))?;
        verify_payload(update, &bytes)?;
        let valid_format = match self {
            Self::Deb => bytes.starts_with(b"!<arch>\ndebian-binary"),
            Self::Rpm => bytes.starts_with(&[0xed, 0xab, 0xee, 0xdb]),
        };
        if !valid_format {
            return Err("更新包格式与当前安装方式不匹配".into());
        }

        let path = format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
        let status = Command::new("/usr/bin/pkexec")
            .args(["--disable-internal-agent", program, argument, &path])
            .stdin(Stdio::null())
            .status()
            .map_err(|error| format!("无法启动系统安装程序：{error}"))?;
        match status.code() {
            Some(0) => Ok(InstallExit::Installed),
            Some(126) => Ok(InstallExit::Cancelled(bytes)),
            Some(127) => Err("系统未授予安装权限，或授权代理不可用（退出码 127）".into()),
            _ => Err(format!("系统安装程序失败（{status}）")),
        }
    }
}

fn verify_payload(update: &Update, bytes: &[u8]) -> Result<(), String> {
    let config: ReleaseChannel =
        serde_json::from_str(CHANNEL_CONFIG).map_err(|_| "更新配置无法读取")?;
    let decode = |value: &str| {
        STANDARD
            .decode(value)
            .ok()
            .and_then(|data| String::from_utf8(data).ok())
            .ok_or("更新签名编码无效")
    };
    let key = decode(config.public_key.as_deref().ok_or("更新渠道未配置")?)?;
    let key = PublicKey::decode(&key).map_err(|_| "更新公钥无效")?;
    let signature = Signature::decode(&decode(&update.signature)?).map_err(|_| "更新签名无效")?;
    key.verify(bytes, &signature, true)
        .map_err(|_| "安装前更新包签名校验失败".to_string())
}
