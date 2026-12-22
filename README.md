# milkup v2

milkup 是一个以本地 Markdown 文件为中心的桌面编辑器。可以在源码、混合和渲染模式之间切换，原文始终保存在 Markdown 文件中。

## 写作和图片

- 首次安装时，内置的图片和大纲插件默认启用。可以在插件面板关闭它们，重新启动后仍会保留你的选择。
- 在侧栏展开大纲，点标题跳转，或用方向键浏览和折叠层级。长文档会在后台建立索引。
- 从文件菜单选择“插入图片”，也可以直接粘贴或拖入图片。混合模式下单击图片编辑原文，双击查看大图。多张图片一次插入，一次撤销。撤销保留已写入磁盘的原图。
- 如果文档要随文件夹一起移动，建议使用相对路径并一并携带图片目录。未保存的草稿可以将小图嵌入正文。网络图片默认关闭，配置图床后仍须在上传前确认。

详见[图片保存与预览](plugins/images/README.md)、[大纲导航](plugins/outline/README.md)和[插件开发指南](docs/plugin-development-guide.md)。

## 本地开发

在仓库根目录使用 Node.js 24 和项目指定的 pnpm 11.7.0。安装工作区依赖后，可直接运行图片和大纲单元测试。两组测试使用本仓库的插件 SDK。

```sh
pnpm install --frozen-lockfile
pnpm test:images
pnpm test:outline
pnpm --filter @milkup/desktop typecheck
```

## Linux 候选包

Ubuntu 26.04 amd64 的私有引擎候选包将应用和 WebKitGTK 一起安装。应用构建使用[固定的引擎产物](release/webkitgtk-2.54.4.json)。只有重新编译引擎才需要整库构建环境。日常编辑、插件开发和安装应用都无需编译 WebKit。

[Linux 打包与验证说明](docs/linux-private-webkit-candidate.md)涵盖源码签名、引擎复用、应用打包和安装验收。系统 WebKitGTK 包用于对照。仓库里的候选包验证记录不代表已经公开发布。
