# 安装、更新与卸载

[返回首页](../README.md) · [常见问题](faq.md)

以下步骤适用于 Apple Silicon Mac。请准备提供插件管理功能的 DeepSeek Harness、GitHub Desktop 和 Node.js 26。其他系统暂未完成同等验证。

## 获取源码

1. 在 GitHub Desktop 登录有权访问仓库的账号，打开 **File → Clone Repository…**。
2. 在 **URL** 页填入 `https://github.com/Yuvvei/dsh-cytisus.git`，选择一个长期保留的空目录，点击 **Clone**。私有仓库需要访问权限。
3. 选择 **Repository → Show in Finder**。同一层应有 `package.json`、`package-lock.json`、`cordis.patch.yml`、`index.js`、`client.js` 和 `src`。这一层就是仓库根目录。

## 构建工作台

选择 **Repository → Open in Terminal**，逐行执行以下命令。第一行应显示 v26 开头的版本号。

```sh
node --version
npm ci
ls dist/index.html
pwd
```

初次安装通常需要联网下载依赖。`npm ci` 会重新安装锁定版本的依赖，并通过 `prepare` 执行 `npm run build`。如果安装成功但生命周期脚本被禁用，请在核对脚本后手动运行 `npm run build`。构建失败时先停止安装，查看[排查方法](faq.md)。

## 链接到 DSH

1. 复制 `pwd` 输出的完整目录路径。请勿选择 `dist`、`src` 或单个文件。
2. 在 DSH 打开「插件 → 添加插件」，粘贴路径。核对来源后点击「安装」。宿主可能访问依赖镜像源，并以你的本机权限运行插件。
3. 在已安装列表确认 `dsh-cytisus` 已启用。按宿主提示重载，从侧栏打开 Cytisus。已有项目时，请先备份，再进行[上手练习](usage.md)。

本地链接依赖该目录。移动或删除目录会使链接失效。请勿同时启动两个指向同一份研究数据的实例。

## 更新与卸载

更新前导出项目、核实备份并关闭工作台。用 GitHub Desktop 拉取更新，在仓库根目录再次运行 `npm ci`，随后重载插件。请检查「AI 回执」里的版本。

卸载时在 DSH「插件」页面停用并移除链接。解除链接会保留本地数据。重新安装后可能再次打开旧项目。请按机构的数据保留要求管理备份和导出文件。
