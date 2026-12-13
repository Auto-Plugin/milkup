# Linux 私有 WebKitGTK 候选包与 PDF 取证

目标为 Ubuntu 26.04 amd64、GTK 3、WebKit2GTK 4.1。这里的私有模式只生成未签名的候选包。首发需要同一包的安装和实际输出证据。保留原 [首发门槛](linux-native-pdf-release-plan-2026-11-16.md) 和联合引擎交接中更近的 UI、WebProcess 同版要求。本文没有给任何包授予通过结论。

## 包和启动路径

- 原 `linux-deb` 仍使用系统 WebKitGTK。schema 1 校验器拒绝把它标成私有引擎或填写安装验收已通过。
- `scripts/release/private_webkit.py build` 调用同一个干净提交的 Tauri 构建入口，开启 `private-webkit`。构建期仅重定位临时 pkg-config 副本，检查 JSC、WebKitGTK、Web 扩展的 2.54.4 版本、私有库目录、头文件目录和链接别名。插件与输出的两个 C 守卫都从该环境取参数。中间文件 `shell/unassembled.deb` 不能安装或交付。
- 最终单个 `milkup` deb 在 `/usr/bin/milkup-desktop` 保留原入口，完整 CMake 树位于 `/opt/milkup/runtime/webkitgtk-2.54.4`。应用使用固定的 DT_RPATH。UI 与重新执行的输出、插件辅助进程在分派前检查安装标记、受保护路径、实际加载库的设备号、inode 和可执行映射。启动不设置全局加载路径，不写系统 WebKit 目录。检查在 ELF 装载后执行，不防御预加载代码的构造函数。
- 打包时逐 ELF 检查路径并用目标发行版的 `dpkg-shlibdeps` 重新求依赖，显式列出 bubblewrap、xdg-dbus-proxy。包内两种私有 SONAME 不再依赖同名系统引擎。完整解包复核成员、属主、权限、哈希与链接，最后使用原 `bind-nine.py` 对同一 deb、应用 ELF、联合编译结果及独立探针做绑定。schema 3 的 `manifest.json`、`payload.json`、`bound/` 和 `original-pdf-checks/` 是本地候选取证材料。不要将其当成签名或正式渠道元数据。
- 安装标记绑定编译期的 `install.json` 摘要。启动不逐字节哈希大库。包和安装核对阶段必须做完整内容校验。安装中断、运行中升级、当前版本内替换或撤销、旧进程重新派发助手的行为仍需验证。

## 复核输入

见 [SDK 刷新工具](../scripts/release/linux-webkit-inputs/README.md)。后续合并或修正产生新提交时，用实际构建提交重新生成目标。不得把此前目标的证据改名复用。Windows 准备机可复核基线的交接与原九项判定文件。

```powershell
$base = 'D:\me\milkup-linux-pdf-b5a94548-20261213-evidence-sdk\stage-02'
$old = 'D:\me\milkup-linux-native-7081fd08\installed-output-trace-0ac185ab\stock-rebuild\pdf-build-2544-ubuntu'
python -I -B scripts/release/linux-webkit-inputs/compare_replay.py $base --commit b5a945483b58f3dfb44949e174d28edc460363bf --receipt-sha eb7badc614bdcefa800c75c8446593e94c0f20e9c548b33eae0a5ed28f5fc1d4
python -I -B scripts/release/private_webkit.py check-source --engine "$base\candidate\inputs\stock\pdf-build-2544-ubuntu" --original-checks "$old\original-pdf-checks"
```

`compare_replay.py` 只复核保留的记录，过期后会显示 `currentlyFresh=false`。真正构建入口继续实时验签和检查截止时间。重新做 Linux 签名核对时，沿用前一交接的只读 Ubuntu 26.04 SDK 工具环境，以 UID 1000 断网运行。将新候选的 `inputs` 只读映射到 `/inputs`，其 `stock`、`packet` 和 `stock-source` 分别只读映射到 `/diag`、`/diag/profile`、`/diag/stock-input`，新的 `linux-replay` 目录及下属空目录 `scratch` 分别用于 `/evidence` 和 `/work/tmp`。保留两条命令的完整合并输出到 `linux-replay/actual-auth.log` 并要求各自退出 0。

```sh
python3 -I -B /inputs/packet/entry.py inputs --work /evidence/actual --cache /inputs/cache/stock --delta /inputs/cache/delta
python3 -I -B /diag/recheck-inputs.py
```

## 真正构建和验证

整库仍需协调独占时段，主机实测可用物理内存至少 15 GiB 并满足磁盘、并发、虚拟化准入。使用专用无网卡、非容器的 Ubuntu 26.04 amd64 客机，UID 1000，可信 bwrap，客机可用内存至少 8 GiB，scratch 起始 24 GiB、运行保留 12 GiB。保留原单并发、时效和日志上限。历史 3 GiB 客机不能承担整库。将新候选目录只读挂在 `/media/candidate`。

```sh
timeout 210m python3 -I -B /media/candidate/run-verified.py --native --work /scratch/joint-work --out /scratch/joint-proof
```

取回 `joint-proof` 中的 `artifacts.json`、`progress.json`、`joint-runtime.tar.gz`、`compile-proof.zip`，另取 `joint-work/execution/build/install_manifest.txt`，并放入同代构建且具有固定库路径的原生 PDF `probe`。这些文件共同组成下方的 `$inputs`。独立记录 `$pins` JSON，键为 `sourceSha`（完整应用提交）、`sdkProfile`（核验后的 SDK 配置 SHA-256），以及 `artifacts.json`、`progress.json`、`install_manifest.txt`、`probe`、`install.json` 五个文件的 SHA-256。最后一项取自真正的 `joint-work/evidence/install.json`。独立保留此 JSON 本身的 SHA-256 作为 `$pins_sha`。不接受历史对象、单独的 QA 引擎包或会话环境注入。

在同代 Ubuntu 打包环境准备锁定的 pnpm 和 Cargo 依赖、GTK 及其他系统开发包、binutils、dpkg-dev 和 pkg-config。用普通用户、干净检出、新外部输出目录，未设置加载器覆盖。下方 `$engine` 指新输入中的 `stock/pdf-build-2544-ubuntu`，`$original` 指前述已固定摘要的 `original-pdf-checks`。

```sh
sha=$(git rev-parse HEAD)
python3 -I -B scripts/release/private_webkit.py build --sha "$sha" --engine "$engine" --original-checks "$original" --inputs "$inputs" --pins "$pins" --pins-sha "$pins_sha" --out "$out"
python3 -I -B scripts/release/private_webkit.py verify --sha "$sha" --directory "$out/deliverable" --manifest-sha "$manifest_sha"
```

`$manifest_sha` 取自独立保存的构建输出。使用实际新包重做依赖求解和干净桌面安装，原 189 项支持清单只证明其包体来源。安装后在同一台一次性验收客机上给第二条命令加 `--installed`，核对 dpkg 状态、所有安装字节、链接、权限和额外运行时文件。该命令不会执行安装。宿主不安装任何包。

## 安装版大纲入口

在一次性 Ubuntu 26.04 amd64 验收客机上运行。使用可信检出中的脚本、普通用户和已经安装的同一份 deb。原系统 WebKit 包沿用 `--installed-deb` 且不设下面的变体和清单摘要。私有包须显式选 `linux-deb-private`。从独立保存的构建记录取完整源码提交 `$sha`、清单摘要 `$manifest_sha`、应用 ELF 摘要 `$app_sha`，不能从待验目录反推这些值。大纲插件归档、摘要和版本也须对应同一轮验收输入。

```sh
export MILKUP_CANDIDATE_DIR="$out/deliverable" MILKUP_CANDIDATE_SHA="$sha"
export MILKUP_CANDIDATE_VARIANT=linux-deb-private MILKUP_CANDIDATE_MANIFEST_SHA256="$manifest_sha"
export TAURI_APP_PATH=/usr/bin/milkup-desktop MILKUP_NATIVE_EXPECTED_BINARY_SHA256="$app_sha"
export MILKUP_PLUGIN_ARCHIVE="$archive" MILKUP_PLUGIN_ARCHIVE_SHA256="$archive_sha"
export MILKUP_P7_OUTLINE_VERSION="$archive_version" MILKUP_P7_OUTLINE_CASE=ordinary MILKUP_P7_OUTLINE_PHASE=smoke
MILKUP_NATIVE_EVIDENCE_DIR="$session_root/outline-preflight" node tests/native/tauri-p7-outline-performance.mjs --installed-deb --preflight
```

预检调用检出中的 `private_webkit.py verify --installed`，复核 deb、安装文件清单与权限、dpkg 归属和版本、八个运行时角色及完整九项 PDF 绑定。固定输入还包括原判定器、六份夹具、四份冻结检查、补丁顺序和仅替换合约摘要后的原准入脚本。预检写入 `plan.json`，不启动应用。缺失摘要、包型不匹配或验证失败时直接停止。

协调好独占显示和二进制后，使用干净配置、新的证据目录、同一普通用户的 X11 会话和已就绪的本地 Tauri 驱动。保持 WebKit 默认加载路径和沙箱，禁止用 root 或关闭沙箱来解决观测失败。

```sh
MILKUP_NATIVE_EVIDENCE_DIR="$session_root/outline-smoke" MILKUP_P7_BINARY_CONFIRMED=1 MILKUP_NATIVE_EXCLUSIVE_DISPLAY=1 \
  node tests/native/tauri-p7-outline-performance.mjs --installed-deb
```

脚本在窗口就绪和大纲检查结束时分别写 `runtime-start.json`、`runtime-end.json`。核对新窗口的 PID 与出生时间、同一次启动的 UI 进程及其所有 WebProcess 后代，逐项检查实际映射路径、文件哈希、设备号、inode、沙箱及挂载命名空间。完成前再核对一次安装内容。若普通用户无法读取必要的 procfs 记录、进程树在取样时变化或加载了系统库，保留失败记录并检查原因。两次快照只描述取样时的状态。

`completion.json` 中的 `passed` 仅指所选大纲阶段。此处的 smoke 不评定性能、正常关窗或九项 PDF，`nativePdfTested` 始终为 `false`。私有候选不进入原系统包的公开更新选择路径。

## 实际 PDF 证据

使用受支持的普通用户、全新 HOME、默认字体、WebKit 沙箱及默认加载环境。原绑定器输出的 `identity.json` 取独立记录的摘要。以 `$d` 表示同一份 deliverable，`$deb` 是其中唯一候选包，`$session` 是新证据目录。

```sh
python3 -I -B "$d/bound/admission.py" prepare "$session" --package "$deb" --build "$d/bound/identity.json" --build-sha "$identity_sha"
```

逐项使用相同参数调用 `begin`、`observe`、`seal`，另传 `--mode` 和对应的 `--owner`，观测时加 `--web`。记录真实操作产生的 `result.pdf` 与 `ui-proof`，不预置输出。四份连字与部首正负对照、两份应用导出及打印到文件、三个原生引擎对照须来自同一会话。UI 和 WebProcess 的实际库、进程出生身份、独立挂载命名空间和沙箱状态都须匹配。用同一会话的新输出执行原判定，需要 Poppler、PyMuPDF 和 pypdf。

```sh
python3 -B "$d/bound/evaluate.py" "$session" --build "$d/bound/identity.json" --build-sha "$identity_sha" --series "$d/original-pdf-checks" --output "$report"
```

保留原 7 pt、链接区域和目标、无链接负例、可见墨迹与真实文本检查。纸张方向和分页、非文件打印队列及取消、正常关窗、IME、升级回退和卸载文档保护均需单独留证。确定安全维护负责人、复核公告及补丁时限、补齐源码和许可清单、验证撤回及重建之前，私有运行时不能作为已完成的公开分发方案。版本检查继续采用已有 GitHub Releases 路径，不引入额外的自动更新服务。
