# Windows installer template

Milkup uses the NSIS template from Tauri CLI 2.11.4, commit `8909f221d1515955fc843808032bdc5d62209c96`. The accompanying files contain the upstream licenses. [Upstream template](https://github.com/tauri-apps/tauri/blob/8909f221d1515955fc843808032bdc5d62209c96/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi)

The template adjusts first-time WebView2 installation in three places.

- An empty or `0.0.0.0` machine version falls back to the current user's version. If neither registry hive has a usable version, the installer follows the selected provisioning mode.
- The bootstrapper and offline installer share a launch command. It quotes the temporary executable path and checks the launch error flag before reading the child process's exit code.
- When the embedded bootstrapper exits with an error, the standard installer reports its exit code and offers two recovery paths: reconnect and retry, or run the offline installer.

| Template | SHA-256 of the LF file |
| --- | --- |
| Upstream | `20f4ecc730defb71f1342eaeaec4021df13be3d843abba0effe88ea5835fa079` |
| Milkup | `bbca5443aaeebb35e63524027462c15257fff95aa0dbca3a4d92e11f5cf21e97` |

When upgrading the Tauri CLI, compare its new template to the pinned upstream file and reapply these changes. To restore the CLI's bundled template, revert the commit that sets `bundle.windows.nsis.template`.
