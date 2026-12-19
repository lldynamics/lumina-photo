# 自己用的一个相册 (v1.2.0)

适用于 **macOS、Linux 和 Windows** 的本地相册。支持浏览和整理 **10 万级照片与视频**、按硬盘目录管理原片，以及在局域网内和家人共享图库。识别、索引和缩略图生成在本机完成。

---

## 核心特性

### 1. 10 万级多媒体极速浏览与全格式支持
- **按月/按日分桶虚拟时间轴与持久化缩略图缓存**：10 万张照片分桶检索仅需 ~13ms；配合 Justified 自适应等高瀑布流、持久高度缓存零抖动滚动、ThumbHash 瞬时模糊占位、浏览器 IndexedDB 持久化小缩略图缓存（冷启动瞬显，解锁加密目录期间自动暂停写入并在登出/切换账号时清空）、多级带 `mtime` 校验的 WebP 缩略图、右侧全跨度防重叠年份速览滑块，以及按区间拉取的 `Shift + 点击` 连选。
- **全格式与硬件加速播放**：原生支持 JPG / PNG / WebP / AVIF / HEIC / 主流相机 RAW（含 ORF / RW2 / PEF 等扩展格式） / Apple 实况照片（自动通过 ContentIdentifier 与同名 `.mov` 免重复探测配对，支持单张实况原图+视频 `.zip` 套装下载与非 Safari 浏览器自动 fMP4 转码播放）；视频支持 **3 秒静音悬停预览**（带缓存容量清理与奇数宽度兼容）、HTTP `206` Range 秒拖拽，以及不兼容编码一键 fMP4 实时转码（支持 `VideoToolbox / VA-API / QSV / NVENC` 硬件加速、`1080p` / `720p 省流` 画质切换与进度跳转条）。
- **移动端手势整理与 PWA 体验**：支持双指以触点为中心的平滑缩放、左右轻滑切图、底部操作抽屉下拉关闭与系统返回键联动、多选批量调用系统分享保存原图、离线重连提示，以及 PWA 快捷入口与系统分享接收（Web Share Target）。

### 2. 本地 AI 识别与检索
- **中英文截图与文档 OCR（Tesseract.js 离线引擎）**：自动提取截屏、发票、证件、车票与路牌中的中英文文字并同步写入 SQLite FTS5 全文索引，顶部搜索框直接搜图中文字。
- **离线人脸检测与人物相册（Human WASM 引擎）**：自动检测人脸特征向量并采用增量内存质心聚类生成人物相册，支持人物命名、合并重复人物、隐藏次要人物，以及在灯箱详情内对单张人脸一键**纠错重归属 / 拆分新人物**；重扫索引自动保留已命名人物归属。
- **AI 自然语言语义搜图 & 以图搜图（SigLIP2 多语言视觉模型）**：支持用自然语言描述画面内容搜图（如“海边日落”“草地上的小狗”），以及从任意照片一键查找视觉构图相似照片；统一走 HEIC/RAW 解码与灰度图 `srgb` 转换，外置硬盘离线时自动延后索引而非跳过；首次启用支持切换官方源或国内加速镜像下载模型并永久离线缓存。

### 3. 超越传统相册的整理与挑片工作台
- **双轨相册体系（真实硬盘目录树 + 跨目录虚拟精选集）**：
  - **相册目录树**：实时映射真实硬盘文件夹（含空文件夹），拖拽或批量移动照片即物理移动原文件（连同关联实况 `.mov`），支持多级目录创建与自定义文件夹封面。
  - **虚拟精选集 & 动态智能相册**：不改动磁盘原文件位置，既可手动组合主题影集，也可按星级、收藏、媒体类型、RAW、实况、截屏、体积、标签与日期范围创建实时更新的**动态智能相册**。
- **精确查重 + 相似连拍并排挑片**：同时提供 SHA-256 精确重复清理与 64-bit dHash 相似连拍聚类；内置 **2–4 张并排放大对比挑图器**（支持同步缩放平移与单张独立缩放平移，一键仅保留最佳照片）。
- **交互式裁剪 / 翻转工作台、一键还原原图 & 批量时区修正**：灯箱内置可视化裁剪与构图编辑器（支持自由裁切、`1:1` / `4:3` / `3:2` / `16:9` / `9:16` 常用画幅比例、左/右旋 90°、水平/垂直翻转），单帧照片原位保存时自动在 `.lumina-originals` 保护最初母版原片、几何同步人脸框归属并支持随时**一键无损还原原图**；`HEIC`、`RAW` 与**实况照片**支持「另存为新照片」，完整继承拍摄时间、GPS 与星级标签而不破坏原实况动静配对；同时支持相机跨时区偏移与批量修改拍摄时间/地点。
- **老照片年代**：在照片信息面板选择「标注年代」，或多选后在「修正时间/地点」中批量标注。时间线可显示「约 1986 年」「1984–1988 年」或「年份不详 · 冬季」。可另记判断依据与扫描日期，原文件记录时间保留。日期筛选按已知年份范围的交集匹配，仅有季节的照片归入年份不详。
- **足迹地图、那年今日与空间瘦身分析**：内置离线逆地理编码词典自动解析「国家 · 省份 · 城市」并在交互式地图按视口缩放自适应聚合展示；自动生成往年同日回忆卡片；按照片/视频/实况/RAW/截屏可视化统计占用空间并定位大文件。
- **外部重命名追踪 & 外接硬盘掉线熔断防丢**：在 Finder / 文件管理器中移动或重命名照片后，增量扫描自动按文件指纹原地迁移全部星级、收藏、标签与备注；外接硬盘拔出时自动触发防误删熔断保护。

### 4. 家庭多成员权限隔离、断点续传与元数据备份
- **家庭多账号与图库级权限隔离**：支持配置独立管理口令及多成员账号（支持在线编辑昵称、角色、重置口令与可见图库），提供 `管理员 (admin)`、`可整理成员 (member)`、`只读访客 (viewer)` 三级角色，并按 `allowedLibraryIds` 贯穿媒体、相册、标签、智能相册、人物/AI 检索与 SSE 进度全链路隔离；会话令牌支持 30 天有效期、登出服务端吊销（`revoked_sessions`）以及私有资源 `Cache-Control: private`。
- **文件夹口令与排除显示**：可给指定文件夹设置独立访问口令（未解锁时隐藏子目录、张数与封面，禁止未授权新建子目录、导入、导出、分享、改名与删除；支持会话身份绑定与重命名自动续期），或将该目录从全局相册和搜索中排除。
- **全功能上传助手、后台队列与分片断点续传**：支持任意页面拖拽文件/多级文件夹或 `Ctrl/Cmd+V` 粘贴上传、手机 PWA 系统分享直传，以及保留原目录层级/按月归档/平铺模式；内置 Web Worker 后台零带宽预检查重（单图、实况套装与队列内重复）与 4 MiB 并发分片断点续传（暂停保留断点、取消时请求释放临时分片、失败单项重试、后台悬浮进度条、导入后自动加入精选集/打标签/触发 AI 索引），登出或目录重锁时自动清理客户端续传凭据；管理员同时支持可取消的异步宿主机目录导入与支持 SMB/NFS 轮询的自动收件箱。
- **局域网 mDNS / Tailscale 访问与隐私脱敏分享**：支持安全 Data URL 二维码扫码直连与公开分享链接 `/s/<token>`（支持独立口令、防伪造真实客户端 IP 限流、过期时间，以及照片、视频和实况视频的脱敏浏览与下载）。
- **元数据备份与合并**。备份包含精选集、标签、星级、收藏、备注、文件夹排除显示规则、OCR 文字与人物命名归属。归档会剥离口令哈希、会话吊销记录和外链分享令牌。合并时校验 ZIP 条目大小与 CRC，按图库身份、相对路径和内容指纹匹配媒体，并显示跳过的未匹配记录。匹配照片的评分、备注等字段会按备份更新，标签和精选集成员关系会追加。合并前会预览匹配情况和冲突。多个人物对应同一人时默认保留当前归属，也可明确选择按备份拆分。系统会先创建 `pre-restore` 快照，再次导入快照时仍按同样规则合并。如果期间有其他写入，合并会停止，请待扫描和编辑完成后重试。创建备份时可以查看进度或取消。

> 元数据备份不包含原始照片或视频。请另行将原文件备份到独立位置。移动文件、物理旋转照片或跨磁盘移动相册时，原片安全留底会保存在 `.lumina-retained-original-*`、`.lumina-retained-folder-*` 或 `.lumina-originals` 隐藏目录中，用于纠正并发修改和异常恢复。「空间与大文件」只统计可清理的转移留底和历史编辑版本。确认整理无误后，管理员可将这些目录移入系统废纸篓。编辑留底仅清理已登记且目录版本未变的中间版本。无法确认的母版目录会单列为待核对，默认保留。请将隐藏目录和原片一起备份。新备份包含母版关联，重新挂载原目录后可通过合并恢复经双向内容校验的关联。旧版归档缺少该信息时仍须手动核对。

合并备份、清理图库留底时，预览结果只可确认一次，最长有效 15 分钟。备份、整理记录或待清理清单变化时，请重新预览。普通转移留底会逐文件核对内容和在线副本，无法核实的文件会保留。

在「管理本地照片目录」中选择「核验索引」，可重新检查旧副本的快速摘要并修正不一致的尺寸。大文件只核对大小和首尾内容，不等同于全文件校验。

原片还原会核对媒体编号、编辑后文件和备份的内容指纹。升级前的编辑备份若缺少身份记录，可在原目录的 `.lumina-originals` 中手动核对。公开分享每页显示最多 120 项，打包下载涵盖整份分享。

### 上传助手与 iPhone 入库

[iOS 工程](mobile/LuminaTransfer.xcodeproj)和[独立上传接收器](mobile/nas/)位于 `mobile/`。使用 iOS 17 或更新版本，按[配置与本地验证说明](mobile/README.md)设置签名和接收端。只浏览本机照片或已登录的 NAS 图库时，无需部署接收器。接收器单独运行，主服务的构建和启动命令不会启动它。

- 网页上传前可预览目标路径、同名冲突和空间余量。可以自动改名，也可以先搁置冲突项。名称、长度和修改时间相同的文件仍须核对内容。小文件批量导入按原件分别记录结果，重试仅处理未完成项。发现重复时可选将已有照片加入目标精选集。
- 网页允许置顶、暂停和重试单项。浏览器在本账号下保留最近一批未完成任务的恢复信息，最长 24 小时，包含文件名、相对路径和导入选项，不保存原件。刷新后按提示重选原文件或目录，核对后继续。浏览器存储空间不足时请保留当前页面。
- 在「手机备份」中为 iPhone 选择自动收件箱并生成配对码。让上传助手接收器与主相册访问同一个收件箱，双方都需要读写其中的 `.lumina-transfer` 目录。用配对页面生成的 `LUMINA_TRANSFER_EXPORT_DIR` 和 `LUMINA_TRANSFER_TARGET_ID` 配置接收器。改绑目标图库或文件夹后请更新配置并重新配对。HTTPS 网页生成的配对信息还包含返回相册的链接。
- 手机上「待入库」表示接收器已保存原件，相册仍在处理。入库后保留多相册归属和收藏，后续同步只追加关系，手机上取消收藏或移出相册不会移除网页端已有整理。独立备份需要另行配置并核验，请勿仅凭上传完成提示删除手机照片。
- 普通同步投递按副本入库，收件箱原件会保留。建议先写入 `.part` 文件，关闭后再改成最终文件名。实况照片请尽量同时交付同名照片和视频。分批到达时，相册可在同一目标目录内补齐已核验的自动副本。单独整理过的视频会保留。
- 上传助手的自动移动需要清单中的路径、字节数和 SHA-256 均匹配，自动清理仅限本次已核验交接的留底。手动「立即入库」会移动新原件、按规则处理重复文件和清理可核验的留底，请先确认传输结束。需要清理已复制文件时使用「核验并清理」。
- 「我的上传历史」可按时间和来源查看近 90 天的汇总。成员只能查看自己的记录，全局管理员可在「上传历史与设备」中按用户和设备筛选并查看收件箱和 iPhone 的汇总。访客不可查看。记录不包含原件路径、文件名或配对令牌。

## 隐私与数据

- 原片存放在选择的图库目录里。索引、缩略图、离线模型和备份默认存放在 `~/.lumina-photo`，可通过 `LUMINA_DATA_DIR` 更改。
- macOS 和 Linux 上的数据目录应由运行服务的用户独占。启动会收紧旧版默认数据目录的权限，自定义目录需要由该用户持有并设置为 `0700`。
- 相册网页中的文件夹「加密」为网页访问加设口令。拥有系统文件权限的用户可以直接访问原片。排除规则控制目录在全局相册和搜索中的展示。
- 如果在 Finder 或文件管理器中把受保护文件夹移走或重命名，扫描可能暂停，以免照片脱离原来的隐私规则。请先恢复原位置，再通过应用内的文件夹操作整理；原文件不会因此被删除。
- 主相册会显示服务器磁盘预警。数据目录、数据库或临时目录所在卷的可用空间低于 2 GiB 时提示，低于 1 GiB 时暂停新写入并返回 HTTP 507。仍可浏览已有缩略图、下载原片、停止任务和删除旧备份。后台每 10 秒复查，所有受保护卷恢复至至少 1.25 GiB 后继续扫描、生成缩略图和回填索引。手动操作请先确认已完成的部分，再重试剩余项。
- 导入时会单独检查目标卷，照片和配对视频合计写入后须留有 1 GiB。目标卷空间不足时可释放空间后重试分片合并。空间检查无法为并发写入锁定容量，正在执行的操作仍可能失败。
- 未完成的分片上传会占用临时存储：每个账号最多保留 32 个会话和 16 GiB 声明容量，全局最多 128 个会话和 64 GiB，并保留至少 1 GiB 可用空间。请及时完成上传或等待过期清理。
- 普通 multipart 导入每次最多接收 8 GiB。分片合并时，临时卷还需要能容纳一份完整文件。超出额度可分批上传，空间不足时释放空间后可重试分片合并。
- 地图默认使用离线底图。切换到在线底图后，底图提供方会收到瓦片坐标、缩放级别和请求端 IP，可据此推断浏览的区域。安装依赖和下载离线 AI 模型时也会连接对应的软件源。
- 元数据备份自动剥离登录口令与文件夹加密口令哈希，但仍包含图库路径、文件名、拍摄位置、OCR 文字、备注与人物归属，请按私人数据保管。分享链接含有访问令牌，创建时可为接收者设置口令和有效期。

---

## 快速启动

### macOS 下载包

Apple Silicon Mac 可从 [GitHub Releases](https://github.com/lldynamics/lumina-photo/releases) 下载对应的 `macos-arm64` 磁盘镜像或压缩包。打开镜像或解压后，将「自己用的一个相册.app」复制到应用程序目录。系统要求、签名状态及首次启动是否需要联网安装依赖请以对应发布页为准。

### 软件更新

全局管理员可在「设置中心 → 软件更新」查看当前运行版本，也可从 macOS 菜单栏或 Linux 托盘的「软件更新…」进入。点击「检查更新」后，相册服务向 GitHub 请求本项目的最新公开稳定版信息，不发送照片、路径或账号资料。成功结果在服务端内存中复用 60 秒，打开页面不会主动联网检查。

页面提供更新说明、发布页和适用的下载入口。请在运行相册的主机上手动安装，程序不会自行替换文件或重启。更新前等待上传和扫描完成，分别备份原片和相册数据。Mac 下载版请先退出相册再替换原位置的 App。NAS 请保留数据卷和挂载配置，确认镜像依赖与更新包匹配。源码或容器构建可能包含尚未发布的修改，请先核对差异。若构建记录的提交时间晚于版本号更高的稳定版，页面会提示并隐藏直接下载入口。

### 从源码启动的环境要求
- **Node.js 22.16+（22.x）或 24+**，并启用内置 SQLite FTS5。可运行 `node scripts/check-runtime.mjs` 验证当前环境，无需安装 Docker 或外部数据库服务。
- Linux 还需要带 `ctypes` 的 Python 3，以调用内核的原子文件操作。
- macOS 优先使用系统 `sips` 解码 RAW。对系统不支持的 DNG，可将 LibRaw 的 `dcraw_emu` 加入启动服务时使用的 `PATH`。全尺寸编辑和导出不会使用内嵌缩略图。

### 获取源码

```bash
git clone https://github.com/lldynamics/lumina-photo.git
cd lumina-photo
```

按下方对应平台的方式启动，随后从托盘或终端打开服务显示的地址（默认 `http://127.0.0.1:3840`）。首次使用时，在相册主机上读取数据目录中的 `.owner-access`，用其内容登录管理员账号，再设置管理员口令并添加图库目录。默认数据目录是当前用户主目录下的 `.lumina-photo`。

### 方式一：在 macOS 上从源码构建桌面开发版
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
3. 也可在 Finder 中双击项目里的 [start-mac.command](start-mac.command) 启动，会自动显示菜单栏图标并打开浏览器。

开发版沿用普通启动时的图库配置和默认端口。需要和日用相册同时运行时，可从终端为开发版指定独立的数据目录和端口，例如 `LUMINA_DATA_DIR="$PWD/.data/dev" PORT=3841 npm start`，再添加测试用的照片目录。

### 方式二：Linux / macOS 命令行启动（桌面环境自动带系统托盘）
```bash
./start.sh
```

首次运行时，`start.sh` 会安装依赖并构建项目。依赖已安装时，也可以运行 `npm start`。

- **macOS**：`npm start` 与 `./start.sh` 也会在屏幕右上角菜单栏自动显示相册状态图标（通过 SSH 无界面会话运行或设置 `LUMINA_NO_TRAY=1` 时自动跳过）。
- **Linux 桌面**：自动检测系统托盘组件（支持 `AyatanaAppIndicator3` / `AppIndicator3` / GTK StatusIcon / PyQt6 / PyQt5），点击托盘同样支持打开相册、复制地址、开关「开机自动启动」、查看日志与安全退出；也可运行 `npm run desktop:install` 注册系统应用菜单快捷方式 `lumina-photo.desktop`。无图形界面的服务器或 NAS 会自动以纯后台无托盘模式静默启动。
- **纯无头模式启动**：`npm run start:headless`（或设置 `LUMINA_NO_TRAY=1`）。

### NAS 容器版

快速启动使用内置 HTTPS。先准备照片目录、单独的应用数据目录和设备信任的证书。将证书链 `fullchain.pem` 与私钥 `private-key.pem` 放在项目、照片库和备份目录之外。证书 SAN 需包含实际访问的域名或 IP。用拥有数据目录、可读取两个证书文件的普通账号执行以下命令。已有部署请沿用原来的数据目录、账号和挂载设置。

```bash
# 在项目根目录执行，替换下面三个值
export LUMINA_PHOTOS_DIR=/volume1/photos
export LUMINA_CERTS_DIR=/volume1/private/lumina-certs
export LUMINA_PUBLIC_ORIGIN=https://photos.example.com:3840
export PUID="$(id -u)" PGID="$(id -g)"
mkdir -p -m 700 ./data
(
  set -e
  test -d "$LUMINA_PHOTOS_DIR" || { echo "请检查照片目录 $LUMINA_PHOTOS_DIR"; exit 1; }
  for file in fullchain.pem private-key.pem; do
    test -f "$LUMINA_CERTS_DIR/$file" && test -r "$LUMINA_CERTS_DIR/$file" && test -s "$LUMINA_CERTS_DIR/$file" ||
      { echo "缺少或无法读取 $LUMINA_CERTS_DIR/$file"; exit 1; }
  done
  docker compose config --quiet
  docker compose up -d --build --wait
  docker compose ps
)
```

使用支持 `bind.create_host_path` 和 `up --wait` 的 Docker Compose。示例只读挂载两个证书文件，检查缺失变量并拒绝自动创建空挂载目录。容器状态为 `healthy` 后打开 `LUMINA_PUBLIC_ORIGIN` 对应的地址。续签并替换证书文件后，用相同环境变量执行 `docker compose up -d --force-recreate --wait` 重新挂载。服务会核对有效期和主机名。排查失败可运行 `docker compose logs --tail=50 lumina-photo`。

NAS 和 Mac 共用服务端及网页。仓库根目录提供标准多阶段 [Dockerfile](Dockerfile) 与 [docker-compose.yml](docker-compose.yml)（内置 Node.js 24、GNU coreutils、Python 3 ctypes、Perl、FFmpeg/FFprobe、`heif-convert`、`dcraw_emu` 与 VA-API 驱动，并通过 `/api/health` 健康检查）。

- 如需通过更新包热更新已有容器，运行 `npm run package:nas` 会在 `dist/nas/` 生成带 SHA-256 清单的程序更新包；将包内的 `server/dist` 和 `web/dist` 分别只读挂载到对应目录即可保留原有图库、应用数据、证书和账号配置。服务端依赖有变动时需一并更新镜像，更新前请核对 `server/dist/build-info.json`。RAW 全尺寸编辑与转码不使用内嵌缩略预览。
- Linux / NAS 支持在挂载 `/dev/dri` 后自动探测启用 **VA-API / Intel QSV / NVENC** 硬件视频转码（也可通过 `LUMINA_VIDEO_HWACCEL` 指定或关闭），失败时自动回退软编；并支持灯箱内切换 `1080p` / `720p 省流` 转码档位。
- 推荐在容器内通过 `LUMINA_TRASH_DIR` 指定与照片库同卷的独立回收目录（避免 XDG Trash 落入容器可写层或跨盘拷贝）；对于 SMB/NFS 挂载或海量目录，可设置 `LUMINA_SCAN_INTERVAL_MIN` 开启定时增量补扫，并用 `LUMINA_SCAN_CONCURRENCY` 限制并发；低功耗 NAS 还可通过 `LUMINA_AI_THROTTLE_MS`（每张间隔毫秒数）、`LUMINA_AI_QUIET_HOURS`（如 `01:00-07:00` 仅在夜间触发自动 AI 索引）与 `LUMINA_AUTO_BACKUP_INTERVAL_HOURS` / `LUMINA_AUTO_BACKUP_KEEP`（定时元数据自动备份与轮转）实现无人值守运维；管理员可在网页「设置中心 → 运行与诊断」中自检媒体工具、查看部署建议并一键清理可重建预览缓存。
- 网页分享使用容器配置的 HTTPS 访问地址，接收设备需要能访问该地址并信任证书。

### Windows 命令行启动

在项目目录打开命令提示符，运行 `npm run install:all`，再运行 `npm start`。服务启动后打开终端显示的本机地址。

Windows ARM64 使用原生 Node.js 时，视频处理需要系统提供 FFmpeg。将 `ffmpeg.exe` 和 `ffprobe.exe` 所在目录加入 `PATH`，或通过 `FFMPEG_PATH` 和 `FFPROBE_PATH` 指定可执行文件的完整路径。

Windows 单文件复制、移动、物理旋转和跨磁盘相册移动使用系统复制，并核对扩展属性（EA）及附加数据流；目录复制还会核对访问控制条目。无法核对或目标文件系统不支持相应属性时会停止并保留来源。含链接或其他重解析点的目录、不能查询卷能力的路径（包括部分 SMB 网络共享）以及只读文件可能无法完成上述操作。

安全物理旋转要求文件系统支持硬链接及可靠的原子替换。macOS 当前仅对本地 APFS 启用，Linux 对常见本地文件系统启用；其他不支持安全操作的卷会保留原片并报错。旋转会保留原片快照及实际被替换的版本，所需空间会增加。

### 使用 HTTPS 访问

升级后已有浏览器会话需要重新登录。旧版创建的文件夹分享链接需要重新发布。

本机 HTTP 默认可用。服务默认拒绝向非本机地址提供 HTTP。先在本机设置管理员口令或家庭账号，再准备受访问设备信任的 PEM 证书链与私钥。证书的 SAN 必须包含实际访问的域名或 IP；请将私钥放在项目和备份目录之外，仅允许当前用户读取。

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

### 开发与测试命令

本机回归会先单独运行 10 万条分桶测试，避免与其他测试争用处理器。浏览器性能面板中的 `lumina.timeline.firstVisibleThumbnail` 从时间轴请求开始计时，止于首个可见缩略图触发加载事件。复用已加载图片时可能不会产生新样本。
```bash
npm run install:all    # 安装前后端依赖
npm run typecheck      # 运行服务端与前端 TypeScript 静态类型检查
npm run build          # 原子化编译服务端与按需拆包前端静态资源
npm run build:desktop  # 生成 dist/desktop-dev 下的 macOS 开发版或 Linux 桌面启动器与图标资源
npm run package:macos -- /path/to/node-distribution  # 从干净提交生成 Apple Silicon 下载包
npm run desktop:install # 将桌面应用快捷方式安装到 ~/Applications 或 ~/.local/share/applications
npm test               # 运行全部服务端与前端自动化测试（在本机回归通过后才推送，保持 GitHub Actions 禁用）
node scripts/check-upload-roundtrip.mjs # 用网页队列、临时图库与真实 multipart 编解码验证重名、部分重试、查重和历史
(cd server && node --import tsx ../web/benchmarks/upload.mts) # 测量 1 万和 10 万项队列规划、恢复匹配及 10 GiB 合成分片哈希
npm run benchmark:timeline # 临时生成 10 万条索引，串行测量分桶、编码和中文搜索的中位数及 P95
npm run benchmark:contention # 在临时图库并发运行照片扫描、缩略图生成、时间线搜索和条目查询
(cd server && node --import tsx benchmarks/backup-limit.mts) # 独立验证接近 2 GiB 的数据库备份、解压完整性和超限拒绝，临时目录需预留至少 12 GiB
(cd server && node --import tsx benchmarks/export-large.mts) # 在临时图库生成 100001 份小型 JPEG，分批导出并逐文件比对，运行可能需要数小时
npm run test:server    # 仅运行服务端单元、性能与安全回归测试
npm run test:web       # 仅运行前端核心工具单元测试
npm start              # 启动生产服务并自动显示系统菜单栏 / 托盘图标
npm run start:headless # 以纯命令行无托盘模式启动
```

混合负载测试在 10 万条合成记录中搜索「旅行」，同时扫描 256 张生成的 JPEG。默认发起 24 轮搜索，每轮两个请求共享一个新的缓存键。设置环境变量 `BENCH_ROUNDS` 可延长搜索阶段。每轮都会核对完整的二进制结果，结束时检查缩略图数量。跨版本比较时还应核对输出的 `sha256`。

输出中的 `coldMs` 包含首次查询的启动开销，`searchPair` 统计同一轮两个搜索全部完成的耗时，`probe` 从每次定时器预定触发时刻计到单条照片信息返回，包含事件循环排队时间。`scanMs` 包含缩略图生成，`peakMiB` 为采样到的进程常驻内存峰值。测试使用进程内请求，不计网络传输和界面渲染。

### 长测性能监测

设置 `LUMINA_PERF_INTERVAL_MS=3000` 后，服务每 3 秒向标准错误输出一条 `lumina-perf` JSON。默认关闭，只接受 1000–60000 毫秒的整数。长测请将日志写入容量充足的目录并定期轮转。监测记录只含汇总指标，标准错误中可能混有其他应用日志。

- `cpuPct` 按一个逻辑核心为 100% 计算，`hostCpuPct` 是整机占用率。`loopUtil`、`loopP99Ms` 和 `loopMaxMs` 反映主事件循环，延迟采样分辨率为 10 毫秒。
- `phases` 记录次数、累计耗时、最大耗时和线程 CPU 毫秒数。队列等待 `workerQueue`、大小探测 `sizeProbe`、汇总复用 `summaryHit` 和工作线程读取 `workerRead` 分开记录。读取可能包含候选构建 `matchBuild` 和汇总 SQL `summarySql`，不可相加。分页 SQL 见 `pageSql`，事务 `transaction` 包括回调。缺少线程 CPU 计数时返回 `null`。
- `fsReadOps` 和 `fsWriteOps` 是系统报告的块操作增量，部分平台始终为零。`walBytes` 表示 WAL 文件大小。Linux 可读取 `/proc/self/io` 时，`io` 提供进程累计读写字节。macOS 可用下面的命令附加进程采样器（需要 clang），每 3 秒输出累计的 `readBytes`、`writtenBytes` 和 `pageIns`。以 `at` 毫秒时间戳对齐，取相邻样本差值。

```bash
cd server
LUMINA_PERF_INTERVAL_MS=3000 BENCH_ROUNDS=100 node --import ./benchmarks/macos-io.mjs --import tsx benchmarks/contention.mts 2>perf.log
```

---

## 常用快捷键（时间轴与灯箱）

| 快捷键 | 功能说明 |
| :--- | :--- |
| `←` / `→` | 灯箱内切换上一张 / 下一张（自动跨月预加载） |
| `1` – `5` / `0` | 快速打星评级（1–5 星）或清除星级 |
| `F` | 切换收藏状态 |
| `R` / `Shift + R` | 顺时针 / 逆时针物理旋转照片 90° |
| `C` | 打开交互式裁剪、翻转与画幅比例编辑器 |
| `I` | 展开 / 收起右侧拍摄参数、OCR 文字与人物归属面板 |
| `X` / `Delete` | 将当前照片安全移入软件回收站（不直接删盘，二次确认才进系统废纸篓） |
| `Shift + 点击` | 时间轴区间连选多张照片（可选 2–4 张开启并排对比） |
| `Esc` | 退出灯箱、对比视图或取消多选 |

---

## 环境变量配置

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3840` | Web 服务监听端口 |
| `HOST` | `127.0.0.1` | 默认仅本机访问；监听非本机地址需要配置 HTTPS，或显式允许明文 HTTP |
| `LUMINA_TLS_CERT` / `LUMINA_TLS_KEY` | 空 | 同时设置 PEM 证书链和私钥文件路径以启用内置 HTTPS（TLS 1.2 及以上）；配置不完整或无效时拒绝启动 |
| `LUMINA_PUBLIC_ORIGIN` | 空 | 可选的 HTTPS 访问源地址，如 `https://photos.example:3840`；用于访问向导及分享二维码 |
| `LUMINA_ALLOW_INSECURE_LAN` | 空 | 设为 `1` 才允许非本机 HTTP；仅在已经确认传输层受到保护时使用 |
| `LUMINA_DATA_DIR` | `~/.lumina-photo` | SQLite 数据库、缩略图缓存、离线模型与备份存放目录 |
| `LUMINA_LG_CACHE_MB` | `4096` | 1800px 高清预览图 LRU 磁盘缓存上限（MB） |
| `LUMINA_ADMIN_PASSCODE` | 空（可在网页「安全与成员」设置） | 通过环境变量托管管理员口令时，本机也需要登录。托管图库缺少该变量时会拒绝启动 |
| `LUMINA_STORE_ADMIN_PASSCODE` | 空 | 仅在需要切回数据库托管时使用。将它设为 `1`，并在一次正常启动中通过 `LUMINA_ADMIN_PASSCODE` 提供新口令。成功启动后移除这两个变量 |
| `LUMINA_ALLOWED_ROOTS` | 不限制 | 可选限制允许浏览/导入/导出的宿主机根目录白名单（逗号或系统路径分隔符分隔） |
| `LUMINA_CORS_ORIGINS` | 空 | 明确允许跨域访问的前端源地址；本机开发服务器需自行配置，例如 `http://localhost:5173` |
| `LUMINA_TRUST_PROXY` | `false` | 后端仅可由可信反向代理访问时，设为 `true` 或 `1` 以信任 `X-Forwarded-*` 请求头（用于 HTTPS Cookie `Secure`、同源 Origin 校验与按真实客户端 IP 限流） |
| `LUMINA_NO_TRAY` | 空 | 设为 `1` 时禁用右上角菜单栏 / Linux 系统托盘图标 |
| `LUMINA_OPEN_ON_READY` | 空 | 设为 `1` 时服务就绪后自动在默认浏览器打开页面 |
| `LUMINA_TRASH_DIR` | 系统废纸篓 | 可选自定义回收目录（推荐 NAS 容器指向与照片库同卷的独立目录，替代 XDG Trash） |
| `LUMINA_VIDEO_HWACCEL` | `auto` | 视频硬件转码策略：`auto`（自动探测 VideoToolbox / VA-API / QSV / NVENC）、`vaapi`、`qsv`、`nvenc`、`videotoolbox` 或 `off` |
| `LUMINA_VAAPI_DEVICE` | `/dev/dri/renderD128` | Linux VA-API 硬件加速渲染设备路径 |
| `LUMINA_SCAN_CONCURRENCY` | `min(6, max(2, CPU-1))` | 覆盖后台扫描并发数（范围 `1–12`，低功耗 NAS 可设为 `1` 或 `2`） |
| `LUMINA_SCAN_INTERVAL_MIN` | `0`（关闭） | 定时增量补扫间隔分钟数（范围 `5–1440`，适合 `inotify` 受限或 SMB/NFS 挂载的 NAS 图库） |
| `LUMINA_AI_THROTTLE_MS` | `0`（不限速） | 后台 AI 索引每张照片间的限速间隔毫秒数（范围 `0–5000`，低功耗 NAS 推荐 `200–500`） |
| `LUMINA_AI_QUIET_HOURS` | 空（全天允许） | 后台自动 AI 索引静默时段（如 `01:00-07:00`，仅在指定时段自动触发，手动点击立即执行不受限） |
| `LUMINA_AUTO_BACKUP_INTERVAL_HOURS` | `0`（关闭） | 定时自动元数据备份间隔小时数（范围 `1–720`，生成 `lumina-auto-backup-*.zip`） |
| `LUMINA_AUTO_BACKUP_KEEP` | `7` | 定时自动元数据备份保留份数上限（范围 `1–50`，轮转清理不影响手动创建的备份） |
| `LUMINA_PERF_INTERVAL_MS` | `0`（关闭） | 长测性能监测采样间隔毫秒数（范围 `1000–60000`，每周期向 stderr 输出 `lumina-perf` JSON 汇总指标） |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 内置静态二进制 | 可指定可执行文件的完整路径。启动会试运行 ffprobe，Apple Silicon 使用原生 arm64 版本。无可用内置版本时尝试系统路径，最后回退到 ExifTool。可在「运行与诊断」查看状态。 |

> 已有图库如果在旧版本通过 `LUMINA_ADMIN_PASSCODE` 托管口令，升级时请先带此变量正常启动一次，让程序登记托管模式，再恢复登录自启。自启配置不保存明文口令，需从私有运行环境提供，或按上表切回数据库托管。Windows 自定义数据目录需使用具有私有访问控制的 NTFS 目录。

## 许可证

本仓库的原创内容采用 [MIT 许可证](LICENSE)。第三方依赖、AI 模型和在线地图瓦片遵循各自的许可证及署名要求。导入的照片和视频适用原有授权。
