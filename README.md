# Lumina Photo · 自己用的一个相册

在 macOS、Linux、Windows 或 NAS 上浏览、整理和备份照片与视频。原片保留在指定目录，索引和缩略图由本机生成。网页和公开分享页使用简体中文。

## 快速开始

在已有源码目录安装 **Node.js 22.16+（22.x）或 24+**，确保内置 SQLite 支持 FTS5。Linux 还需带 `ctypes` 的 Python 3。首次运行时在仓库根目录执行以下命令。

```sh
node scripts/check-runtime.mjs
npm run install:all
npm start
```

1. 在运行服务的电脑打开终端显示的本机地址，默认是 `http://127.0.0.1:3840`。首次使用先创建管理员账号，再开放网络访问。
2. 选择用户主目录下的普通照片目录。外接硬盘和 NAS 路径需先设置 [`LUMINA_ALLOWED_ROOTS`](docs/configuration.md)。建议先用少量副本试用，重命名、移动和旋转会改动原片。
3. 上传后核对图库和回执。元数据备份不含原片，请在独立存储上保留原片副本。

macOS 和 Linux 也可运行 `./start.sh`。无图形界面时可使用 `npm run start:headless`。下载版、Windows 托盘和首次登录说明见[安装指南](docs/installation.md)。

## 使用与维护

| 任务 | 说明 |
| --- | --- |
| 看照片、搜索、挑片和分享 | [图库与快捷键](docs/gallery.md) |
| 网页上传、手机配对和自动入库 | [上传指南](docs/uploads.md) · [iOS 客户端](mobile/README.md) |
| 保护原片、备份和恢复 | [数据与恢复](docs/data-and-recovery.md) |
| 部署 NAS、配置证书或调整目录 | [NAS 容器](docs/nas.md) · [安装与 HTTPS](docs/installation.md) · [环境变量](docs/configuration.md) |
| 修改和验证代码 | [开发与本地验证](docs/development.md) · [变更记录](CHANGELOG.md) |

本仓库的原创内容采用 [MIT 许可证](LICENSE)。第三方依赖、AI 模型和在线地图瓦片遵循各自的许可证及署名要求。导入的照片和视频适用原有授权。
