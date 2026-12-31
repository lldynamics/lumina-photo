# 环境变量

[返回快速开始](../README.md)

## 相册主服务

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3840` | Web 服务监听端口 |
| `HOST` | `127.0.0.1` | 默认仅本机访问；监听非本机地址需要配置 HTTPS，或显式允许明文 HTTP |
| `LUMINA_TLS_CERT` / `LUMINA_TLS_KEY` | 空 | 同时设置 PEM 证书链和私钥文件路径以启用内置 HTTPS（TLS 1.2 及以上）；配置不完整或无效时拒绝启动 |
| `LUMINA_PUBLIC_ORIGIN` | 空 | 可选的 HTTPS 访问源地址，如 `https://photos.example:3840`。用于访问向导及分享二维码，也可作为已授权的相册备用地址 |
| `LUMINA_TRUSTED_GALLERY_ORIGINS` | 空 | 同一主相册的其他 HTTPS 地址，以逗号分隔。iOS 可向这些地址发送登录凭据。见[配置和迁移步骤](gallery-origins.md) |
| `LUMINA_ALLOW_INSECURE_LAN` | 空 | 设为 `1` 才允许非本机 HTTP；仅在已经确认传输层受到保护时使用 |
| `LUMINA_DATA_DIR` | `~/.lumina-photo` | SQLite 数据库、缩略图缓存、离线模型与备份存放目录 |
| `LUMINA_LG_CACHE_MB` | `4096` | 1800px 高清预览图 LRU 磁盘缓存上限（MB） |
| `LUMINA_ADMIN_PASSCODE` | 空（可在网页「安全与成员」设置） | 通过环境变量托管管理员口令时，本机也需要登录。托管图库缺少该变量时会拒绝启动 |
| `LUMINA_STORE_ADMIN_PASSCODE` | 空 | 仅在需要切回数据库托管时使用。将它设为 `1`，并在一次正常启动中通过 `LUMINA_ADMIN_PASSCODE` 提供新口令。成功启动后移除这两个变量 |
| `LUMINA_ALLOWED_ROOTS` | 用户主目录的普通子目录 | 用于浏览、新增图库、导入、收件箱和导出。默认排除隐藏目录、macOS 的 `~/Library`、Windows 的 `AppData`，不可直接导入整个主目录。外接盘和 NAS 请显式列出所有允许的根目录，如 `["/Volumes/Photos","/Volumes/Incoming"]`。也支持逗号或系统路径分隔符，配置后替代默认范围。已有图库登记会保留 |
| `LUMINA_CORS_ORIGINS` | 空 | 明确允许跨域访问的前端源地址；本机开发服务器需自行配置，例如 `http://localhost:5173` |
| `LUMINA_PROXY_IP_HEADER` | 空 | 仅信任反代时有效。默认核对各来源头，地址不一致会拒绝需要限流的请求。多层反代可指定由可信代理强制覆盖的 `X-Real-IP`、`CF-Connecting-IP` 或 `X-Forwarded-For`（最右地址）。首次初始化仍要求所有来源均为内网或本机地址。 |
| `LUMINA_TRUST_PROXY` | `false` | 后端仅可由可信反向代理访问时，设为 `true` 或 `1` 以信任回环地址及下列白名单内的直属代理。代理必须覆盖转发头。HTTPS 响应启用一年 HSTS，切换前请确认域名可持续使用 HTTPS |
| `LUMINA_TRUSTED_PROXY_IPS` | 空 | 上一项开启时额外信任的代理 IP，以逗号分隔，例如 `192.168.1.10,192.168.1.11`。不接受域名或 CIDR |
| `LUMINA_NO_TRAY` | 空 | 设为 `1` 时禁用右上角菜单栏 / Linux 系统托盘图标 |
| `LUMINA_OPEN_ON_READY` | 空 | 设为 `1` 时服务就绪后自动在默认浏览器打开页面 |
| `LUMINA_TRASH_DIR` | 系统废纸篓 | 自定义回收目录建议与图库同卷。恢复时在 `.lumina-trash-info/*.json` 核对 `storedName`、原路径 `originalPath` 和移入时间 `deletedAt`（毫秒时间戳），再将文件移回空闲位置。中断时保留的 `.pending` 需人工核实。此目录包含原件和路径，请限制访问 |
| `LUMINA_TRASH_RETENTION_DAYS` | 关闭 | 仅适用于自定义回收目录。明确设置 1–36500 的十进制整数后，服务启动时及此后每天永久清理到期且身份与记录一致的普通文件。无记录的旧文件、目录、链接、已变化或无法核实的文件一律保留。启用前请核实独立备份 |
| `LUMINA_VIDEO_HWACCEL` | `auto` | 视频硬件转码策略：`auto`（自动探测 VideoToolbox / VA-API / QSV / NVENC）、`vaapi`、`qsv`、`nvenc`、`videotoolbox` 或 `off` |
| `LUMINA_VAAPI_DEVICE` | `/dev/dri/renderD128` | Linux VA-API 硬件加速渲染设备路径 |
| `LUMINA_SCAN_CONCURRENCY` | `min(6, max(2, CPU-1))` | 覆盖后台扫描并发数（范围 `1–12`，低功耗 NAS 可设为 `1` 或 `2`） |
| `LUMINA_SCAN_INTERVAL_MIN` | `0`（关闭） | 定时增量补扫间隔分钟数（范围 `5–1440`，适合 `inotify` 受限或 SMB/NFS 挂载的 NAS 图库） |
| `LUMINA_AI_THROTTLE_MS` | `0`（不限速） | 后台 AI 索引每张照片间的限速间隔毫秒数（范围 `0–5000`，低功耗 NAS 推荐 `200–500`） |
| `LUMINA_AI_QUIET_HOURS` | 空（全天允许） | 后台自动 AI 索引静默时段（如 `01:00-07:00`，仅在指定时段自动触发，手动点击立即执行不受限） |
| `LUMINA_AUTO_BACKUP_INTERVAL_HOURS` | `0`（关闭） | 定时自动元数据备份间隔小时数（范围 `1–720`，生成 `lumina-auto-backup-*.zip`） |
| `LUMINA_AUTO_BACKUP_KEEP` | `7` | 定时自动元数据备份保留份数上限（范围 `1–50`，轮转清理不影响手动创建的备份） |
| `LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS` | `0`（关闭） | 完整数据库快照间隔，单位为小时。仅接受正整数，超过 `720` 按 `720` 处理。从首次启用或最近一次成功快照开始计时，跨重启保留，到期后补做一次，任务繁忙时重试。快照保存在 `backups/db-snapshots/` |
| `LUMINA_AUTO_SNAPSHOT_KEEP` | `5` | 自动完整数据库快照保留份数。正整数最多按 `30` 处理，其他值回退到 `5`。只轮转已核验的自动快照，手动、升级前和异常副本保留 |
| `LUMINA_LOG_LEVEL` | `info`（测试环境 `error`） | 服务端日志等级：`debug`、`info`、`warn`、`error`、`silent` |
| `LUMINA_LOG_FORMAT` | 非 TTY 生产默认 `json`，其余 `text` | 服务端日志输出格式：`json`（结构化日志，适合容器采集）或 `text` |
| `LUMINA_PERF_INTERVAL_MS` | `0`（关闭） | 长测性能监测采样间隔毫秒数（范围 `1000–60000`，每周期向 stderr 输出 `lumina-perf` JSON 汇总指标） |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 内置静态二进制 | 可指定可执行文件的完整路径。启动会试运行 ffprobe，Apple Silicon 使用原生 arm64 版本。无可用内置版本时尝试系统路径，最后回退到 ExifTool。可在「运行与诊断」查看状态。 |

> 已有图库如果在旧版本通过 `LUMINA_ADMIN_PASSCODE` 托管口令，升级时请先带此变量正常启动一次，让程序登记托管模式，再恢复登录自启。自启配置不保存明文口令，需从私有运行环境提供，或按上表切回数据库托管。Windows 自定义数据目录需使用具有私有访问控制的 NTFS 目录。

## 手机备份与桌面自启

手机可以通过配对码手动连接。需要从主相册发现接收器并登记设备时，在主服务配置以下两项。

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LUMINA_TRANSFER_ENDPOINT` | 空 | 手机可访问的 HTTPS 接收地址，例如 `https://backup.example.com/transfer`。可包含路径，不能包含用户名、密码、查询参数或片段 |
| `LUMINA_TRANSFER_PAIRING_KEY` | 空 | 主服务和对应接收器使用相同的随机密钥，32 至 256 个可打印 ASCII 字符，不含空格。每个接收器使用独立密钥，必须与上传令牌不同 |

在 macOS 和 Linux 上，启用自启时会记录已设置的快照间隔、保留份数、日志等级、日志格式和接收地址。修改后请在新环境中重新启用自启。自启文件不会保存配对密钥、上传令牌或管理员口令。只保存接收地址无法完成设备配对，需要让启动进程从私有环境读取密钥。

也可以在支持 Unix 文件权限的主机上使用私有文件。主服务的 `LUMINA_DATA_DIR` 必须是绝对路径，目录内的 `.phone-pairing.json` 包含 `endpoint` 和 `key` 两个字段。主服务只有在上述两个环境变量都未设置时才读取该文件。接收器未设置配对密钥时，会读取主存储根目录的 `.pairing-key` 纯文本文件。请使用服务账号拥有的独立普通文件，权限设为 `0600`，不要使用软链接或硬链接。

## NAS 上传接收器

下表用于 [接收器](../mobile/README.md)，与相册主服务分别配置。使用与主项目一致的 Node.js 版本（22.x 从 22.16 起，或 24 及以上），设备配对依赖内置的 `node:sqlite`。

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LUMINA_TRANSFER_HOST` | `127.0.0.1` | 可选 `0.0.0.0`，供隔离的容器网络使用。手机通过受信任的 HTTPS 反向代理访问 |
| `LUMINA_TRANSFER_PORT` | `PORT` 或 `18370` | 监听端口，范围 1 至 65535，优先使用接收器专用变量 |
| `LUMINA_TRANSFER_TOKEN` | 必填 | 至少 32 个字符的私有上传令牌。不要放进 URL、启动项或版本库 |
| `LUMINA_TRANSFER_INBOX` | 必填 | 接收器主存储根目录，存放上传分片、原件和回执。请填写绝对路径 |
| `LUMINA_TRANSFER_BACKUP` | 必填 | 独立备份根目录，须与主存储位于不同挂载文件系统，目录不能互相包含。须先挂载根目录。首次启动通过检查后可创建 `objects/`，已有只读副本目录可沿用。另行配置独立备份任务复制原件 |
| `LUMINA_TRANSFER_EXPORT_DIR` | 空 | 需要入库时填写配对页生成的自动收件箱路径。与主存储、备份及正式图库分开，主服务和接收器都需要读写其中的 `.lumina-transfer` |
| `LUMINA_TRANSFER_TARGET_ID` | 空 | 配对页生成的 64 位小写十六进制目标标识。必须与导出目录同时设置或同时留空，改绑后重新生成配置 |
| `LUMINA_TRANSFER_INBOX_KEY` | 自动入库必填 | 主相册与接收器共同使用的独立密钥，32 至 256 位不含空格的可打印 ASCII。用于验证入库清单、回执与实时证明。请按[升级步骤](nas.md#自动入库)配置，勿写入收件箱或配对码 |
| `LUMINA_TRANSFER_TRUST_PROXY` | 关闭 | 仅在回环代理会覆盖 `X-Forwarded-For` 时设置为 `1`。接收器取最右侧地址用于限流，地址无效时回退到直连地址。与主服务的 `LUMINA_TRUST_PROXY` 分开设置 |
| `LUMINA_CATALOG_INDEX` | 空 | 可信流程生成的已有照片索引目录，包含按 SHA-256 命名的 JSON 文件，禁止普通图库账号写入 |
| `LUMINA_CATALOG_ORIGINALS` | 空 | 索引中 `original` 相对路径对应的原件根目录 |
| `LUMINA_CATALOG_BACKUPS` | 空 | 索引中 `backup` 相对路径对应的独立备份根目录，须与原件根目录位于不同挂载文件系统 |

三个 `LUMINA_CATALOG_*` 变量须一起设置或全部留空。索引只用于定位候选文件，接收器仍会检查挂载和文件内容。单次批量校验的资源总量上限为 16 GiB。

在 `mobile/` 使用 `node --env-file=.env nas/server.mjs --check` 可在启动前只读核对配置、存储根、已有对象目录和访问权限。该检查不创建目录、不启动监听，也不能证明外部复制已完成。Compose 的宿主机目录变量与容器内路径不同，见 [NAS 接收器部署](nas.md#可选的-iphone-接收器)。
