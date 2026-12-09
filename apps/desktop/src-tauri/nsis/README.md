# Windows installer template

Milkup uses the NSIS template from Tauri CLI 2.11.4, commit `8909f221d1515955fc843808032bdc5d62209c96`. The accompanying files contain the upstream licenses. [Upstream template](https://github.com/tauri-apps/tauri/blob/8909f221d1515955fc843808032bdc5d62209c96/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi)

The template checks Evergreen registration before first-time WebView2 provisioning and again when the Microsoft installer returns zero. It accepts a `REG_SZ` consisting of four nonempty decimal components with at least one nonzero digit. An invalid machine registration falls back to the current user. The machine lookup uses the 32-bit registry view. The user lookup follows the app's registry view. [Microsoft's Evergreen detection guidance](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution#detect-if-a-webview2-runtime-is-already-installed)

Both embedded modes abort on extraction or launch failure. They quote the temporary executable path and check the launch error flag before inspecting the exit code. A standard bootstrapper error includes the exit code and offers two recovery paths. Users can reconnect and retry or run the offline installer. If neither hive has a valid version after a zero exit, setup stops before the application install section. Launch and uninstall still require separate native acceptance.

| Template | SHA-256 of the LF file |
| --- | --- |
| Upstream | `20f4ecc730defb71f1342eaeaec4021df13be3d843abba0effe88ea5835fa079` |
| Milkup | `8bdebc130161d94ecf3483d386f5f5d452a39a92d794198c5911eec8e55e6d2d` |

When upgrading the Tauri CLI, compare its new template to the pinned upstream file and reapply these changes. To restore the CLI's bundled template, revert the commit that sets `bundle.windows.nsis.template`.
