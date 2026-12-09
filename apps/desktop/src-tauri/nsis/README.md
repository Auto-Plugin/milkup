# Windows installer template

Milkup uses the NSIS template from Tauri CLI 2.11.4, commit `8909f221d1515955fc843808032bdc5d62209c96`. The accompanying files contain the upstream licenses. [Upstream template](https://github.com/tauri-apps/tauri/blob/8909f221d1515955fc843808032bdc5d62209c96/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi)

Two changes apply to first-time WebView2 installation.

- An empty or `0.0.0.0` machine version falls back to the current user's version. If neither registry hive has a usable version, the installer follows the selected provisioning mode.
- The bootstrapper and offline installer share a launch command. It quotes the temporary executable path and checks the launch error flag before reading the child process's exit code.

| Template | SHA-256 of the LF file |
| --- | --- |
| Upstream | `20f4ecc730defb71f1342eaeaec4021df13be3d843abba0effe88ea5835fa079` |
| Milkup | `9394267afa322c9545f15f917543ee33ff244fcd3846051c3940ee94da9e220a` |

When upgrading the Tauri CLI, compare its new template to the pinned upstream file and reapply these changes. To restore the CLI's bundled template, revert the commit that sets `bundle.windows.nsis.template`.
