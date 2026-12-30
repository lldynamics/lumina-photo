# 安装、更新与 HTTPS

[返回快速开始](../README.md)

以下源码命令都从仓库根目录运行。容器部署参见 [NAS 指南](nas.md)。

## macOS 下载包

Apple Silicon Mac 可从 [GitHub Releases](https://github.com/lldynamics/lumina-photo/releases) 下载对应的 `macos-arm64` 磁盘镜像或压缩包。打开镜像或解压后，将「自己用的一个相册.app」复制到应用程序目录。系统要求、签名状态及首次启动是否需要联网安装依赖请以对应发布页为准。

## 软件更新

全局管理员可在「设置中心 → 软件更新」查看当前运行版本，也可从 macOS 菜单栏或 Linux 托盘的「软件更新…」进入。点击「检查更新」后，相册服务向 GitHub 请求本项目的最新公开稳定版信息，不发送照片、路径或账号资料。成功结果在服务端内存中复用 60 秒，打开页面不会主动联网检查。

页面提供更新说明、发布页和适用的下载入口。请在运行相册的主机上手动安装，程序不会自行替换文件或重启。更新前等待上传和扫描完成，分别备份原片和相册数据。Mac 下载版请先退出相册再替换原位置的 App。NAS 请保留数据卷和挂载配置，确认镜像依赖与更新包匹配。源码或容器构建可能包含尚未发布的修改，请先核对差异。若构建记录的提交时间晚于版本号更高的稳定版，页面会提示并隐藏直接下载入口。

## 从源码启动的环境要求
- **Node.js 22.16+（22.x）或 24+**，并启用内置 SQLite FTS5。可运行 `node scripts/check-runtime.mjs` 验证当前环境，无需安装 Docker 或外部数据库服务。
- Linux 还需要带 `ctypes` 的 Python 3，以调用内核的原子文件操作。
- macOS 优先使用系统 `sips` 解码 RAW。对系统不支持的 DNG，可将 LibRaw 的 `dcraw_emu` 加入启动服务时使用的 `PATH`。全尺寸编辑和导出不会使用内嵌缩略图。

## 获取源码

```bash
git clone https://github.com/lldynamics/lumina-photo.git
cd lumina-photo
```

按下方对应平台的方式启动，从托盘或终端打开服务显示的地址（默认 `http://127.0.0.1:3840`）。新建图库首次打开时，直接填写管理员账号、密码和确认密码，点击「创建并进入相册」。账号支持 2 至 32 位英文字母、数字和 `._-`，不区分大小写。密码为 8 至 256 个字符。以后在浏览器或上传助手中登录时，请同时填写账号和密码。

首次设置仅允许主机本机或内网 HTTPS 访问。最先成功提交的人将成为管理员，请在可信网络中完成设置后再向其他人开放。NAS 使用反向代理时，请确保可信代理覆盖客户端来源头并传递真实内网 IP 和 HTTPS 协议。

已设置密码、使用家庭账号或通过 `LUMINA_ADMIN_PASSCODE` 托管密码的图库沿用原登录方式。旧图库未设置管理员密码，或主动清除密码后，可在 Mac 菜单栏或 Linux 托盘选择「复制初次登录凭据」，60 秒内在主机的本机地址登录。凭据只能使用一次，再次复制会使上一份失效。若无此入口，可在本机使用数据目录中 `.owner-access` 的内容登录。登录后请到「安全与成员」设置管理员口令。

## macOS 桌面开发版
1. 首次运行时安装依赖，并构建应用与图标：
   ```bash
   npm run install:all
   npm run build && npm run build:desktop
   ```
   如需将应用安装到 `~/Applications`（方便在「启动台」或 Spotlight 搜索打开）：
   ```bash
   npm run desktop:install
   ```
2. 双击 `dist/desktop-dev/自己用的一个相册（开发版）.app`。执行安装命令后，也可在 `~/Applications` 中打开同名开发版。系统右上角的相册菜单支持以下操作。
   - 一键打开相册、一键复制本机 / 局域网 / Tailscale 地址
   - 开启或关闭开发版的「开机自动启动」（`com.lumina.photo.dev.plist`）
   - 打开数据目录、查看运行日志、重启服务、安全退出
3. 也可在 Finder 中双击项目里的 [start-mac.command](../start-mac.command) 启动，会自动显示菜单栏图标并打开浏览器。

开发版沿用普通启动时的图库配置和默认端口。需要和日用相册同时运行时，可从终端为开发版指定独立的数据目录和端口，例如 `LUMINA_DATA_DIR="$PWD/.data/dev" PORT=3841 npm start`，再添加测试用的照片目录。

## Linux 和 macOS 命令行启动
```bash
./start.sh
```

首次运行时，`start.sh` 会安装依赖并构建项目。依赖已安装时，也可以运行 `npm start`。

- **macOS**：`npm start` 与 `./start.sh` 也会在屏幕右上角菜单栏自动显示相册状态图标（通过 SSH 无界面会话运行或设置 `LUMINA_NO_TRAY=1` 时自动跳过）。
- **Linux 桌面**：自动检测系统托盘组件（支持 `AyatanaAppIndicator3` / `AppIndicator3` / GTK StatusIcon / PyQt6 / PyQt5），点击托盘同样支持打开相册、复制地址、开关「开机自动启动」、查看日志与安全退出；也可运行 `npm run desktop:install` 注册系统应用菜单快捷方式 `lumina-photo.desktop`。无图形界面的服务器或 NAS 会自动以纯后台无托盘模式静默启动。
- **纯无头模式启动**：`npm run start:headless`（或设置 `LUMINA_NO_TRAY=1`）。

## Windows 命令行与系统托盘启动

在项目目录打开命令提示符，运行 `npm run install:all`，再运行 `npm start`（或直接运行零外部依赖的系统托盘启动脚本 `powershell -ExecutionPolicy Bypass -File desktop\windows\lumina-tray.ps1`，自带多分辨率专属托盘图标，可在通知区域快捷打开相册、复制本机地址、打开数据目录、重启或安全退出）。服务启动后打开终端显示的本机地址。

Windows ARM64 使用原生 Node.js 时，视频处理需要系统提供 FFmpeg。将 `ffmpeg.exe` 和 `ffprobe.exe` 所在目录加入 `PATH`，或通过 `FFMPEG_PATH` 和 `FFPROBE_PATH` 指定可执行文件的完整路径。

Windows 单文件复制、移动、物理旋转和跨磁盘相册移动使用系统复制，并核对扩展属性（EA）及附加数据流；目录复制还会核对访问控制条目。无法核对或目标文件系统不支持相应属性时会停止并保留来源。含链接或其他重解析点的目录、不能查询卷能力的路径（包括部分 SMB 网络共享）以及只读文件可能无法完成上述操作。

安全物理旋转要求文件系统支持硬链接及可靠的原子替换。macOS 当前仅对本地 APFS 启用，Linux 对常见本地文件系统启用；其他不支持安全操作的卷会保留原片并报错。旋转会保留原片快照及实际被替换的版本，所需空间会增加。

## 使用 HTTPS 访问

启用 HTTPS 后请重新登录。若旧文件夹分享缺少目录身份信息，请重新发布对应链接。

本机 HTTP 默认可用。服务默认拒绝向非本机地址提供 HTTP。可在本机设置管理员口令，或配置好 HTTPS 后通过首次设置页完成初始化。请准备受访问设备信任的 PEM 证书链与私钥。证书的 SAN 必须包含实际访问的域名或 IP；请将私钥放在项目和备份目录之外，仅允许当前用户读取。

Linux / macOS 示例（地址和文件路径均需替换）：

```bash
HOST=0.0.0.0 \
LUMINA_TLS_CERT=/path/to/fullchain.pem \
LUMINA_TLS_KEY=/path/to/private-key.pem \
LUMINA_PUBLIC_ORIGIN=https://photos.example:3840 \
./start.sh
```

Windows PowerShell 示例：

```powershell
$env:HOST = '0.0.0.0'
$env:LUMINA_TLS_CERT = 'C:\path\fullchain.pem'
$env:LUMINA_TLS_KEY = 'C:\path\private-key.pem'
$env:LUMINA_PUBLIC_ORIGIN = 'https://photos.example:3840'
npm start
```

`LUMINA_PUBLIC_ORIGIN` 是设备实际使用的 HTTPS 地址，必须可以从访问设备解析并连接；启用内置 TLS 时，启动会检查其主机名与证书 SAN 是否匹配。设备还必须信任签发证书的机构；不要通过忽略证书警告访问。需要使用反向代理时，可保持服务只监听本机 HTTP，并让代理提供可信 HTTPS；代理必须覆盖客户端传来的转发头，并准确设置 `X-Forwarded-Proto: https` 与 `X-Forwarded-Host`。若设置公开地址，二维码和分享链接会使用该地址。只有在隔离保证后端只能被可信代理访问时，才应启用 `LUMINA_TRUST_PROXY`；默认不信任任何转发头，包括来自本机的请求。

若使用 Tailscale 承载 HTTP，应确认双方确实位于受信任的 Tailnet，仅将 `HOST` 绑定到已确认的 Tailscale IP，再显式设置 `LUMINA_ALLOW_INSECURE_LAN=1`。这个开关不会给 HTTP 加密；绑定到 `0.0.0.0` 也会向普通局域网暴露明文服务。
