# Windows distribution candidates

On native x64 Windows run the distribution workflow's source, typecheck and release contracts. Use a fresh output directory for each variant of the selected clean commit.

```powershell
node scripts/release/build-candidate.mjs windows-standard $StandardOutput $ExactCommit
node scripts/release/verify-candidate.mjs "$StandardOutput/deliverable" $ExactCommit windows-standard
node scripts/release/build-candidate.mjs windows-offline $OfflineOutput $ExactCommit
node scripts/release/verify-candidate.mjs "$OfflineOutput/deliverable" $ExactCommit windows-offline
```

The build host needs PowerShell 7.4+, Windows SDK x64 SignTool, pinned 7-Zip 26.06, the project build toolchain, and HTTPS access to Microsoft's x64 discovery URL and the CDN object named in `windows-webview2-runtime.json`. The guest receiving the finished offline installer has a separate, disconnected installation test.

The standard NSIS package uses Tauri's `embedBootstrapper` mode. Set `MILKUP_WEBVIEW2_BOOTSTRAPPER` to the pinned Microsoft original or allow the build to fetch the exact HTTPS CDN object in `windows-webview2-bootstrapper.json`. Tauri reads it from the Cargo target's `.tauri/MicrosoftEdgeWebview2Setup.exe`. The build records its signature and timestamp in `bootstrapper-input.json`. If Evergreen is missing at install time, the embedded Microsoft bootstrapper requires internet access to obtain the full runtime. The version 2 standard manifest records the unique bootstrapper member and its archive identity. Historical version 1 standard receipts retain their original runtime policy.

Tauri CLI 2.11.4 resolves Microsoft's redirect on every offline build. The entry checks the redirect against the reviewed URL and stages the original in the new Cargo target's `.tauri/x64/<GUID>/` directory. Set `MILKUP_WEBVIEW2_INSTALLER` to an existing original to save the download. The default downloads the pinned CDN object. A changed redirect, failed Authenticode primary or missing timestamp binding stops the build. Review a new Microsoft object before updating the pin. [Upstream implementation](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.4/crates/tauri-bundler/src/bundle/windows/util.rs)

Set `MILKUP_7Z_EXE` to the pinned x64 7-Zip executable beside its matching DLL. The default is the Program Files installation. `MILKUP_NSIS_DIR` optionally seeds the target with the verified NSIS 3.11 and Tauri plugin tree. Tauri can also fetch its pinned tools into this isolated target.

The offline build writes the Microsoft primary, additional-signature and timestamp checks to `offline-runtime-input.json`. After Tauri creates the NSIS archive, the entry extracts its unique Microsoft installer member, checks the exact size and SHA-256, and binds those results to the outer SHA-256 in the candidate manifest. Use the separate real-guest results for online supplementation, explainable offline failure and disconnected successful installation, launch and uninstall.

The Windows first release permits unsigned Milkup executables. Keep the Windows/SmartScreen warning visible and publish the final per-file SHA-256 with the download when release is approved. The embedded Microsoft signature covers its runtime installer. Release authorization and update HTTPS and minisign checks remain independent.
