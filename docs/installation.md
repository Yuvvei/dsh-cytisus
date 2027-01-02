# 安装、更新与卸载

[返回首页](../README.md) · [常见问题](faq.md)

以下步骤适用于 Apple Silicon Mac。请准备提供插件管理功能的 DeepSeek Harness 和 Node.js 26。可用 Git 或 GitHub Desktop 获取源码。其他系统暂未完成同等验证。

## 选择安装方式

如果你的 DSH 支持通过 GitHub 地址安装插件，可按[首页的快速安装步骤](../README.md#快速安装)操作。地址安装可能取得默认分支的新提交，构建行为取决于宿主。如果安装失败，可按下文获取源码、在本机构建并链接到 DSH。需要固定版本时，从 [Releases](https://github.com/Yuvvei/dsh-cytisus/releases) 选择正式版本的 Source code (zip)，解压后在包含 `package.json` 的目录打开终端，直接从「构建工作台」开始。没有正式版本时可按下文克隆源码。

## 获取源码

1. 在 GitHub Desktop 打开 **File → Clone Repository…**。
2. 在 **URL** 页填入 `https://github.com/Yuvvei/dsh-cytisus.git`，选择一个长期保留的空目录，点击 **Clone**。公开仓库可以匿名读取。
3. 选择 **Repository → Show in Finder**。同一层应有 `package.json`、`package-lock.json`、`cordis.patch.yml`、`index.js`、`client.js` 和 `src`。这一层就是仓库根目录。

## 构建工作台

使用 GitHub Desktop 时选择 **Repository → Open in Terminal**。在仓库根目录逐行执行以下命令。第一行应显示 v26 开头的版本号。

```sh
node --version
npm ci
ls dist/index.html
pwd
```

初次安装通常需要联网下载依赖。`npm ci` 会重新安装锁定版本的依赖，并通过 `prepare` 执行 `npm run build`。如果安装成功但生命周期脚本被禁用，请在核对脚本后手动运行 `npm run build`。构建失败时先停止安装，查看[排查方法](faq.md)。

### 地址安装提示构建脚本被拦截

若看到 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，说明安装器未批准 Git 依赖的构建脚本。此插件需要用 `prepare` 生成工作台界面。建议先核对源码和版本，按上文在本机构建，再链接项目根目录。请勿为了安装一个插件而对所有依赖开放脚本权限。

## 链接到 DSH

1. 复制 `pwd` 输出的完整目录路径。请勿选择 `dist`、`src` 或单个文件。
2. 在 DSH 打开「插件 → 添加插件」，粘贴路径。核对来源后点击「安装」。宿主可能访问依赖镜像源，并以你的本机权限运行插件。
3. 在已安装列表确认 `dsh-cytisus` 已启用。按宿主提示重载，从侧栏打开 Cytisus。已有项目时，请先备份，再进行[上手练习](usage.md)。

本地链接依赖该目录。移动或删除目录会使链接失效。请勿同时启动两个指向同一份研究数据的实例。

## 更新

1. 先查看[版本记录](../CHANGELOG.md)，记下旧版插件号和来源。导出每个重要项目为 `.cytis`，验证能打开。在项目菜单的[本地数据](privacy.md)中记下数据路径，完全退出 DSH 后单独备份整个文件夹。
2. 根据原安装方式选择下面一行。只保留一个启用的 Cytisus 实例。
3. 重启 DSH，检查插件列表中的版本和启用状态。先用合成示例测试打开、保存和重新打开，再使用原项目。

| 原安装方式 | 如何更新 |
| --- | --- |
| GitHub 地址 | 重开 DSH，在插件管理中查看是否有「更新」。没有时停用并移除旧链接，按首页重新添加。若版本未变或界面打不开，改用下方本地方式。 |
| GitHub Desktop 本地链接 | 确认仓库没有未保存的改动，选择 `main` → **Fetch origin** → 有更新时点 **Pull origin**。在原目录执行 `npm ci`，确认生成 `dist/index.html`。路径未变时保留原链接。 |
| 发布版压缩包 | 将新版本解压到新目录，按上文构建。停用并解除旧链接，再添加新目录。保留旧目录以便回退。 |

请保留平台相关的可选依赖。在目标 Mac 上安装，避免从其他电脑复制 `node_modules`。如果安装器跳过了 `prepare` 或缺少原生组件，请按上文用 Node.js 26 在本机构建。

## 回退与卸载

更新失败时先停用插件，解除新链接，重新链接保留的旧版目录或按旧版标签下载并构建。若新版已升级数据格式，先退出 DSH，另存更新后的数据，再用旧版打开升级前的备份。恢复旧备份可能丢失更新后的工作。

卸载前，在「本地数据」中展开「如何彻底删除数据？」并复制路径。在 DSH「插件」页面卸载后，本地研究资料仍会保留，详见[数据清理说明](privacy.md#清理资料)。
