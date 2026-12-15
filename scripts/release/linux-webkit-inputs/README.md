# WebKitGTK 2.54.4 联合输入复核

`renew.py` 用现有交接目录里的签名验证、包体核对和输入生成程序，刷新 Ubuntu 26.04 amd64 与 Debian trixie-security 的索引。它先把审核过的脚本复制到新目录，逐一固定 SHA-256，随后只从本机缓存读取源码、补丁和 deb。原目录不写入，候选与缓存不共享硬链接。

## 复现

使用 Python 3.11+、Git 和 GnuPG。在现有 Windows 准备机上沿用交接程序里的 Git for Windows GPG 路径。Linux 准备机使用 `/usr/bin/gpg`。从仓库根目录运行，`$out` 每次取一个尚不存在、由当前账号独占的目录。

```powershell
$sdk = 'D:\me\milkup-linux-native-7081fd08\sdk2544-refresh-20261211'
$out = 'D:\me\milkup-2544-inputs-' + [guid]::NewGuid().ToString('N')
$commit = git rev-parse HEAD
python -I -B scripts/release/linux-webkit-inputs/test_renew.py -v
python -I -B scripts/release/linux-webkit-inputs/test_compose.py -v
python -I -B scripts/release/linux-webkit-inputs/test_build_resources.py -v
python -I -B scripts/release/linux-webkit-inputs/renew.py --sdk $sdk --out $out --commit $commit --stage
python -I -B "$out/candidate/run-verified.py" --check-only
```

需要保留 `$sdk` 父目录内的原始交接树，尤其是 `linux-pdf-renew-a10fafe3-20261209`、`linux-pdf-deb-cache-20261209`、`hosted-joint-2544-1580ae9a-draft`、`installed-output-trace-0ac185ab` 和 `guest-seat-closure-2544-1580`。这里取用旧目录中的认证材料。应用目标由 `--commit` 指定，独立校验实际生产包和应用 ELF 时仍须复核提交归属。

- 默认只读取 Ubuntu archive/security 和 Debian security 的官方 InRelease 及其按哈希定位的索引。可加 `--envelopes PATH` 读取预先保存的四份 `SUITE.InRelease`。两种模式均拒绝重定向，缓存缺少 deb 时停止。
- 在原签名时效内，用 `--replay PATH` 读上次输出目录，重新验签及核对包体，全程离线。此参数和 `--envelopes` 互斥。滚动索引取签发后 48 小时与 Valid-Until 中较早者，到点即失效。过期后需重新读取官方元数据。
- 省略 `--stage` 只做认证。启用时需额外约 1 GB 空间。保留原 29 项输入锁、前九个补丁的原始字节和原九项 PDF 验收绑定器。暂存工具会先打印中间摘要。交接采用最终 `receipt.json` 中的 `candidate.manifest` 和 `candidate.launcher`，另存其独立 SHA-256。
- `official-differences.json` 记录签名索引中已找不到的构建包身份。`support.json` 分开报告默认桌面和可选 Noto 对照。仅当包名、版本、架构、池路径、长度、SHA-256 全部相同时才允许更新来源索引。缺项时不生成成功回执。

## 引擎源码与包的对应关系

`baseSeries` 标识经核对的基础补丁集。`--stage` 从维护版上游源码提取受影响的文件，叠加[组字与打印补丁](patches/README.md)。准备工具分别按 PDF 在前、输入法在前和实际安装顺序应用所有变更并逆向还原。每一步都核对文件前后摘要，三个顺序的最终源码必须相同。输入法和打印变更的目标文件互斥。打印补丁只允许修改指定的绘制文件，后续修改同一文件时必须与前一步摘要连续。

`joint` 标识实际交给编译器的联合 ZIP。十三个补丁的顺序和摘要见 `candidate/changes.json` 的 `composition`，逐文件摘要在 ZIP 内的 `series/manifest.json` 和 `source-replay.json`。联合源码、客机校验器、构建脚本和输出清单逐层绑定。签名覆盖上游源码及软件包索引，联合补丁与编译结果另以摘要固定。它们均不代表最终安装包已签名。应用进程与 WebProcess 必须来自同一代构建。

## 本地构建资源

准备清单共 1,250 个文件，包含 `build_resources.py`。其 SHA-256 与配置跟踪脚本的 SHA-256 同时写入原生工作器及 `candidate.resources`。调度器不替换编译器或更改优化、链接和安装参数。初次构建必须使用新的工作目录。

一个独占的 Ubuntu 26.04 客机只执行一份联合构建。启动时宿主至少有 15 GiB 可用物理内存和 80 GiB 可用工作磁盘。编译上限为两项。编译器与链接器必须在 CMake 缓存和 Ninja 规则中均有可验证的调度入口，不能确认时整库只用单任务。链接时不再接纳并行编译。

GObject Introspection 的扫描器会在当前目录创建预处理文件和临时链接程序。配置阶段通过 `GI_SCANNER_EXE` 指定独立入口，在可写的 `/work/build` 内用 SDK 的原始扫描器执行，扫描期间独占链接槽位。源码仍以只读方式挂载在 `/source`。配置跟踪结束后核对 JavaScriptCore、WebKit2、WebKit2WebExtension 三条扫描规则的入口、源码根、库目录、严格告警和输出路径。缺少任意一条时停止构建。

宿主只通过专用单向通道告知是否允许第二项任务。内存低于 3 GiB 时停止许可，连续三次达到 5 GiB 后才重新许可。客机由 root 维护 `/run/milkup-capacity/parallel`，内容为单调时钟纳秒数及一位许可，用空格分隔并以换行结尾。工作器将该目录只读挂载到隔离环境。无许可、信号超过 15 秒、时间倒退或客机可用内存低于 4 GiB 时切回单任务。已开始的编译会正常结束，客机至少有 6 GiB 可用内存且宿主许可后才能启动第二项。资源决定与退出码见 `joint-work/evidence/build-resources.jsonl`。

## 2026-12-13 交接

在本机 `D:\me\milkup-linux-pdf-b5a94548-20261213-evidence-sdk`，四份官方 InRelease 配合按哈希取得的索引形成 `live-01`。`stage-01` 中的 Linux 独立复验只计算 Ubuntu 到期时间，晚于联合入口的真实窗口，已作废。修复后指定 `--replay` 指向 `stage-01` 复用其签名原件，`--commit b5a945483b58f3dfb44949e174d28edc460363bf --stage` 得到 `stage-02`。实物匹配 909 项构建相关包、189 项安装支持包和 1 项单独字体对照。联合输入最早截止 **2026-12-14 15:52:40 UTC**。原过期元数据和改变已签正文的副本各返回 1，未生成成功回执。

| 文件 | SHA-256 |
| --- | --- |
| `stage-02/receipt.json` | `eb7badc614bdcefa800c75c8446593e94c0f20e9c548b33eae0a5ed28f5fc1d4` |
| `stage-02/candidate/input-manifest.json` | `8e703d5771c45da94cbc19ea28c4c1be15b412587b7d79098c6524fbacfb73e1` |
| `stage-02/candidate/run-verified.py` | `0c486cd5463463f6e0aa6f371298b6c6ba927a6c33bdc180390664f896de9b79` |

Windows 上的 GPG 和 Python 完成认证，生成的 `--check-only` 入口另行核对 1,249 项输入和时效。随后在离线 Linux 环境以 UID 1000 运行原 `packet/entry.py inputs` 和 `stock/recheck-inputs.py`，两项均返回 0。复验使用既有 `verified_inrelease` 校验 Debian 双签，并在检查套件与有效期后把其签发时间、48 小时上限和 Valid-Until 纳入同一计算。复验写出 `live-recheck.json` 前即要求最早截止与联合入口完全一致。

独立测试 14 项通过。从 `stage-01` 到 `stage-02`，输入清单只有 `stock/recheck-inputs.py` 及逐层绑定其摘要的 `stock/pdf-build-2544-ubuntu/native-full.py`、`joint_worker.py` 三项变动。Windows 准备回执中的 `linuxInputReplay=false` 只描述该脚本本身，后续 Linux 复验另有记录。

联合整库、正式应用与私有运行库打包、安装端重新求解依赖、同代装载与九项 PDF 验收均需独立实测。旧运行介质的应用、时限、锁与目录摘要仍属旧代。
