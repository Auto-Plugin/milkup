# Linux 私有 WebKitGTK 候选包与 PDF 取证

目标为 Ubuntu 26.04 amd64、GTK 3、WebKit2GTK 4.1。这里的私有模式只生成未签名的候选包。首发需要同一包的安装和实际输出证据。保留原 [首发门槛](linux-native-pdf-release-plan-2026-11-16.md) 和联合引擎交接中更近的 UI、WebProcess 同版要求。本文没有给任何包授予通过结论。

## 包和启动路径

- 原 `linux-deb` 仍使用系统 WebKitGTK。schema 1 校验器拒绝把它标成私有引擎或填写安装验收已通过。
- `scripts/release/private_webkit.py build` 调用同一个干净提交的 Tauri 构建入口，开启 `private-webkit`。构建期仅重定位临时 pkg-config 副本，检查 JSC、WebKitGTK、Web 扩展的 2.54.4 版本、私有库目录、头文件目录和链接别名。插件与输出的两个 C 守卫都从该环境取参数。中间文件 `shell/unassembled.deb` 不能安装或交付。
- 最终单个 `milkup` deb 在 `/usr/bin/milkup-desktop` 保留原入口，保留全部 CMake 安装路径并分离 ELF 调试信息，运行时位于 `/opt/milkup/runtime/webkitgtk-2.54.4`。应用使用固定的 DT_RPATH。UI 与重新执行的输出、插件辅助进程在分派前检查安装标记、受保护路径、实际加载库的设备号、inode 和可执行映射。启动不设置全局加载路径，不写系统 WebKit 目录。检查在 ELF 装载后执行，不防御预加载代码的构造函数。
- 打包时逐 ELF 检查路径并用目标发行版的 `dpkg-shlibdeps` 重新求依赖。另显式要求沙箱使用的 `bubblewrap`、`xdg-dbus-proxy`，以及 libepoxy 运行时加载 `libGLESv2.so.2` 所需的 `libgles2`。包内两种私有 SONAME 不再依赖同名系统引擎。完整解包复核成员、属主、权限、哈希与链接，最后使用原 `bind-nine.py` 对同一 deb、应用 ELF、联合编译结果及独立探针做绑定。schema 3 的 `manifest.json`、`payload.json`、`bound/` 和 `original-pdf-checks/` 是本地候选取证材料。不要将其当成签名或正式渠道元数据。
- 维护版 GTK 媒体后端使用 GStreamer。包中显式依赖 Ubuntu 的 `gstreamer1.0-plugins-base` 和 `gstreamer1.0-plugins-good`，使运行时可发现对应的媒体元素。
- 安装标记绑定发布副本的 `install.json` 摘要，其中保留原编译回执摘要。启动不逐字节哈希大库。包和安装核对阶段必须做完整内容校验。安装中断、运行中升级、当前版本内替换或撤销、旧进程重新派发助手的行为仍需验证。

## 复核输入

见 [SDK 刷新工具](../scripts/release/linux-webkit-inputs/README.md)。应用提交、引擎构建和打包依赖分别记录。每个新应用提交都需要重新编译应用及探针，重新生成包、安装回读和所有原生验收。引擎的原始构建提交和编译器始终保留在引擎交接记录中。当前打包 SDK 需要在有效期内。下面的 `$commit` 指该 SDK 自身的准备目标，`$receipt_sha` 来自独立保留的准备回执。下列第二条校验在 Linux 离线复验完成后执行。

```powershell
$old = 'D:\me\milkup-linux-native-7081fd08\installed-output-trace-0ac185ab\stock-rebuild\pdf-build-2544-ubuntu'
python -I -B scripts/release/private_webkit.py check-source --engine "$out\candidate\inputs\stock\pdf-build-2544-ubuntu" --original-checks "$old\original-pdf-checks"
python -I -B scripts/release/linux-webkit-inputs/compare_replay.py $out --commit (git rev-parse HEAD) --receipt-sha $receipt_sha
```

`compare_replay.py` 只复核保留的记录，过期后会显示 `currentlyFresh=false`。真正构建入口继续实时验签和检查截止时间。重新做 Linux 签名核对时，沿用前一交接的只读 Ubuntu 26.04 SDK 工具环境，以 UID 1000 断网运行。将新候选的 `inputs` 只读映射到 `/inputs`，其 `stock`、`packet` 和 `stock-source` 分别只读映射到 `/diag`、`/diag/profile`、`/diag/stock-input`，新的 `linux-replay` 目录及下属空目录 `scratch` 分别用于 `/evidence` 和 `/work/tmp`。保留两条命令的完整合并输出到 `linux-replay/actual-auth.log` 并要求各自退出 0。

```sh
python3 -I -B /inputs/packet/entry.py inputs --work /evidence/actual --cache /inputs/cache/stock --delta /inputs/cache/delta
python3 -I -B /diag/recheck-inputs.py
```

## 生成固定版本的私有运行时

应用层改动可直接使用已核验的运行时目录，跳至[组装单包](#组装单包)。引擎源码、联合补丁、ABI、配置、工具链或发布基线变化时，先审核差异，再按本节生成新运行时。任何来自不同 SDK 的编译结果都应保留各自的原始身份。

整库需要独占时段。主机实测至少有 15 GiB 可用物理内存和 80 GiB 工作盘空闲空间。使用专用无网卡、非容器的 Ubuntu 26.04 amd64 客机，UID 1000，可信 bwrap，客机可用内存至少 8 GiB。工作盘初始至少 24 GiB，运行时保留 12 GiB，导出前保留 13 GiB。按[资源控制规则](../scripts/release/linux-webkit-inputs/README.md#本地构建资源)最多同时编译两项，内存不足降至一项。签名时效和日志上限始终生效。

将新候选目录只读挂在 `/media/candidate`。启动前独立固定本地作业结束时间，其上限早于联合签名材料的最早截止，另留证据导出、组包和安装验证时间。`remaining` 是启动时按该绝对结束时间计算的正整数秒数。运行途中不能延长窗口或更换签名材料。

```sh
timeout "${remaining}s" python3 -I -B /media/candidate/run-verified.py --native --work /scratch/joint-work --out /scratch/joint-proof
```

保留只读的原始工作器目录 `$run`，包括构建介质回执、准入、关机、串口与原始 `result.tar`。保留其原 SDK 目录 `$worker_sdk`、WebKit 源码、签名、公钥和原始未剥离归档。先独立核对工作器回传与原始签名，按实际构建更新 [运行时锁](../release/webkitgtk-2.54.4.json) 中的各项输入摘要。工具只在无外网的 Ubuntu 环境使用临时副本，按输出审核后固定 `runtimeSHA256`。发布副本可在使用相同锁定工具的环境中重复生成。

```sh
python3 -I -B scripts/release/prepare_webkit_runtime.py --run "$run" --sdk "$worker_sdk" --out "$inputs"
```

原始编译记录中的 SDK 核验、源码准备和完成时间必须有序且早于原截止，工作器回传也必须在该窗口内完成。编译证明 ZIP 保持原始字节。工具对 9 个 ELF 执行 `strip --strip-unneeded`，校验程序头、所有 PT_LOAD 字节和加载路径，只允许 ELF 头中的节表偏移、节数和节名表索引改变。其余成员逐项核对。安装回执中的 `deployment` 记录原回执、工具、工作器与运行时文件清单摘要。完整原件可供调试和复核。审核新锁时也要检查打包目标的库版本和实际插件、沙箱、输入法、导出行为。

## 组装单包

普通用户在 Ubuntu 26.04 amd64 干净检出中执行。准备锁定的 pnpm、Cargo、GTK 开发包、binutils、dpkg-dev、pkg-config 和 GnuPG。使用全新的检出外目录和默认加载路径。只读的 `$inputs` 是上节的发布副本。`$sdk` 是本次复验过的打包依赖目录，其中保留独立的 Linux 重验结果。分别从可信准备回执和离线重验交接中取得 `$sdk_sha`、`$recheck_sha`，后者绑定 `linux-replay/live-recheck.json`。`$original` 是冻结的 `original-pdf-checks`。

```sh
sha=$(git rev-parse HEAD)
engine="$sdk/candidate/inputs/stock/pdf-build-2544-ubuntu"
python3 -I -B scripts/release/private_webkit.py bind-runtime --sha "$sha" --inputs "$inputs" \
  --packaging-sdk "$sdk" --sdk-sha "$sdk_sha" --recheck-sha "$recheck_sha" --out "$engine_pins"
```

保留命令输出的 `pinsSHA256` 作为 `$engine_pins_sha`。按[同代原生 PDF 探针](#同代原生-pdf-探针)编译探针后执行以下两步。每次组包都会检查仓库锁、上游签名、补丁、原始编译凭证与当前打包时限，重算所有安装路径、文件、链接和依赖，最终输出一个包含私有运行时的 deb。

```sh
python3 -I -B scripts/release/private_webkit.py build --sha "$sha" --engine "$engine" --original-checks "$original" \
  --packaging-sdk "$sdk" --inputs "$inputs" --pins "$pins" --pins-sha "$pins_sha" --probe-file "$probe" --out "$out"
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

逐项使用相同参数调用 `begin`、`observe`、`seal`，另传 `--mode` 和对应的 `--owner`，观测时加 `--web`。三个引擎用例由下文协同入口调用这些原命令，不要在同一会话重复执行。记录真实操作产生的 `result.pdf` 与 `ui-proof`，不预置输出。四份连字与部首正负对照、两份应用导出及打印到文件、三个原生引擎对照须来自同一会话。UI 和 WebProcess 的实际库、进程出生身份、独立挂载命名空间和沙箱状态都须匹配。用同一会话的新输出执行原判定，需要 Poppler、PyMuPDF 和 pypdf。

```sh
python3 -B "$d/bound/evaluate.py" "$session" --build "$d/bound/identity.json" --build-sha "$identity_sha" --series "$d/original-pdf-checks" --output "$report"
```

保留原 7 pt、链接区域和目标、无链接负例、可见墨迹与真实文本检查。纸张方向和分页、非文件打印队列及取消、正常关窗、IME、升级回退和卸载文档保护均需单独留证。确定安全维护负责人、复核公告及补丁时限、补齐源码和许可清单、验证撤回及重建之前，私有运行时不能作为已完成的公开分发方案。版本检查继续采用已有 GitHub Releases 路径，不引入额外的自动更新服务。

## 同代原生 PDF 探针

`build-probe` 编译三个引擎对照共用的 GTK 探针。探针使用发布副本中的 WebKitGTK 4.1 接口头文件及两个私有库，链接固定的 DT_NEEDED 和私有 DT_RPATH。检查要求完整应用提交、探针源文件及发布安装标记一致。探针随本轮交接，不放入用户 deb。

```sh
python3 -I -B scripts/release/private_webkit.py build-probe \
  --sha "$sha" --engine "$engine" --original-checks "$original" --packaging-sdk "$sdk" \
  --inputs "$inputs" --pins "$engine_pins" --pins-sha "$engine_pins_sha" --out "$probe_out"
pins="$probe_out/package-pins.json"
probe="$probe_out/probe-output/probe"
```

保留命令输出的 `packagePinsSHA256` 作为 `$pins_sha`，并保留 `probeSHA256`、`probeBuildSHA256`、`probe-compile.log` 和 `probe-output/probe-build.json`。打包工具会重新核对探针内容和编译时标识。不要从待验文件自行推导信任值。

### 三个引擎对照的协同入口

此步骤要等包已经真实安装且窗口实测获准后再做。在没有非回环网卡的隔离 Ubuntu 26.04 amd64 图形客机，通过正常非 root 账户、默认 Fontconfig 和 WebKit 沙箱运行。给 `prepare` 和本工具使用 `umask 077`。运行前按上文使用真正的 `bound/admission.py prepare` 一次，保留新会话。六项应用操作与三个引擎对照都使用同一份 session.json。三个引擎目录起初各自只有原 input.html 与 case.json。完整检出需要含有 tests/helpers/private_webkit_maps.py。

```sh
python3 -I -B scripts/release/private-webkit-probe/capture.py \
  --directory "$d" --sha "$sha" --manifest-sha "$manifest_sha" --identity-sha "$identity_sha" \
  --session "$session" --probe "$probe" --out "$engine_observations"
```

这里的 `probe` 是独立交接的 ELF 绝对路径，`engine_observations` 是检出、候选目录和会话外的新目录。三个引擎用例串行，各自独立启动一个进程。入口在前后调用原始安装检查。探针只接收冻结的 links、no-links 和 radical HTML。保持 JavaScript 关闭、临时 WebKit 上下文、原始视口、A4 和零打印机页边距。

| 真实事件 | 下一步 |
| --- | --- |
| READY | 对该 PID 调用原 begin，成功后才发 LOAD |
| LOADED | 要求唯一 WebProcess 后代，通过实际映射、设备、inode、出生身份及沙箱观测后，调用原 observe，再发 PRINT |
| PRINTED | 原生打印成功回调已写入 result.pdf 和 ui-proof。再次采样原进程与子进程，保持二者存活，调用原 seal 后才发 QUIT |

每项保留控制事件、stderr、打印前后映射以及原会话文件。打印失败后即使又收到 finished 也不会生成成功记录。发生异常时保留整个现场，不复写结果，不跨会话补文件。只有三个引擎用例完成并复核同一安装后，才会生成 `engine-captures.json`。它不评定 PDF 或 P7。原 `evaluate.py` 仍然需要同会话中全部九项真实结果。

## 从已经完成的阶段继续

这里的入口不会恢复中断的 Ninja 任务、签名核验或单项打印。先核对已批准的运行时及本次应用的打包输入。不能把旧签名移到新提交、重新写一份 live-recheck 来延长窗口，也不能用不同提交的系统包或未封存的零散文件创建断点。

### 应用壳完成后交给组包机

`build-probe` 完成后，使用独立保留的应用 pins 文件及其摘要。若联合产物目录是只读的，`--probe-file` 可直接指向已经交接的 `probe-output/probe`。探针仍需与应用 pins、目标源码及安装身份完全一致。下列命令在受信任的同一提交运行。

```sh
python3 -I -B scripts/release/private_webkit.py build \
  --sha "$sha" --engine "$engine" --original-checks "$original" --packaging-sdk "$sdk" --inputs "$inputs" \
  --pins "$pins" --pins-sha "$pins_sha" --probe-file "$probe" \
  --out "$stage" --stop-after-shell
```

将终端给出的 `shellCheckpointSHA256` 独立留存。正常完整构建也会在应用壳成功后向 stderr 写出 `private-shell-checkpoint-sha256=`，供组包中断时恢复。只交接 `$stage/shell-checkpoint/` 内的 `checkpoint.json` 和 `unassembled.deb` 两个普通文件，连同另行移交的同次正式输入。原机用硬链接避免复制 Tauri 产物。接收机上的该目录记作 `$shell_checkpoint`。不要交接 cargo-target、旧 deliverable、签名文件或旧 PDF 结果。中间壳不可安装或交付用户。

```sh
python3 -I -B scripts/release/private_webkit.py build \
  --sha "$sha" --engine "$engine" --original-checks "$original" --packaging-sdk "$sdk" --inputs "$inputs" \
  --pins "$pins" --pins-sha "$pins_sha" --probe-file "$probe" --out "$new_output" \
  --resume-shell "$shell_checkpoint" --checkpoint-sha "$shell_checkpoint_sha"
```

`$new_output` 必须是检出外的新目录。恢复只跳过 Node/Tauri 应用编译。接收原料、生成或恢复断点和输出候选时，分别重新核对固定引擎和本次打包 SDK。当前时间须在该断点绑定的打包窗口内。不同版本的运行时或新打包窗口不能接续此断点。不要从收到的断点目录自行计算信任值。断点的独立摘要、打包输入或联合产物有一项不符就停止，不自动退回到其他包或系统引擎。

组包前先复制并核实唯一中间壳，再按原入口重新求依赖、生成 deb、执行原九项绑定并写入新的 schema 3 清单。候选仍为未签名、未发布和未安装状态。之后必须取得针对新字节的正式签名，在合规的可丢弃桌面按同一候选安装。不得从摘要、断点或编译回执推断发布签名已经存在。

### 已安装候选的引擎取证

首次按前述 `capture.py` 命令运行。可加 `--stop-after engine-links` 或 `--stop-after engine-no-links` 指定在完整用例后暂停。每项在原始 seal 成功、探针正常退出和日志关闭后记录 `engine-checkpoint <模式> <SHA-256>`。把最后一项的摘要保存到独立交接记录。干净断点可以按下列命令继续。

```sh
python3 -I -B scripts/release/private-webkit-probe/capture.py \
  --directory "$d" --sha "$sha" --manifest-sha "$manifest_sha" --identity-sha "$identity_sha" \
  --session "$session" --probe "$probe" --out "$engine_observations" \
  --resume-sha "$last_engine_checkpoint_sha"
```

与应用壳交接不同，取证必须在原客机、同一次启动、同一普通用户和原安装目录中继续。保留原 `session`、`engine_observations` 和探针路径，不重新执行 prepare。入口对原会话加排他锁，再执行原安装核对。仅接受连续完成的用例，每项绑定上一条的摘要、初始安装、会话目录身份、启动 ID、应用和引擎文件身份、原始用例文件及观测日志。只对剩余用例启动探针。全部完成后仍由原判定器评估同会话九项输出。

如果在用例中途停止、残留临时目录、旧记录缺独立摘要、重启、重装或换包，保留现场并从新的完整会话开始。不能删掉半项、重新 seal 旧 PDF、跨机器拼接或补造断点。
