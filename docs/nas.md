# NAS 容器部署

[返回快速开始](../README.md)

## 主相册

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

NAS 和 Mac 共用服务端及网页。仓库根目录提供标准多阶段 [Dockerfile](../Dockerfile) 与 [docker-compose.yml](../docker-compose.yml)（内置 Node.js 24、GNU coreutils、Python 3 ctypes、Perl、FFmpeg/FFprobe、`heif-convert`、`dcraw_emu` 与 VA-API 驱动，并通过 `/api/health` 健康检查）。

- 如需通过更新包热更新已有容器，运行 `npm run package:nas` 会在 `dist/nas/` 生成带 SHA-256 清单的程序更新包；将包内的 `server/dist` 和 `web/dist` 分别只读挂载到对应目录即可保留原有图库、应用数据、证书和账号配置。服务端依赖有变动时需一并更新镜像，更新前请核对 `server/dist/build-info.json`。包内的 [离线恢复工具](data-and-recovery.md) 和配套格式模块也包含在校验清单中。RAW 全尺寸编辑与转码不使用内嵌缩略预览。
- Linux / NAS 支持在挂载 `/dev/dri` 后自动探测启用 **VA-API / Intel QSV / NVENC** 硬件视频转码（也可通过 `LUMINA_VIDEO_HWACCEL` 指定或关闭），失败时自动回退软编；并支持灯箱内切换 `1080p` / `720p 省流` 转码档位。
- 推荐在容器内通过 `LUMINA_TRASH_DIR` 指定与照片库同卷的独立回收目录（避免 XDG Trash 落入容器可写层或跨盘拷贝）；对于 SMB/NFS 挂载或海量目录，可设置 `LUMINA_SCAN_INTERVAL_MIN` 开启定时增量补扫，并用 `LUMINA_SCAN_CONCURRENCY` 限制并发；低功耗 NAS 还可通过 `LUMINA_AI_THROTTLE_MS`（每张间隔毫秒数）、`LUMINA_AI_QUIET_HOURS`（如 `01:00-07:00` 仅在夜间触发自动 AI 索引）与 `LUMINA_AUTO_BACKUP_INTERVAL_HOURS` / `LUMINA_AUTO_BACKUP_KEEP`（定时元数据自动备份与轮转）实现无人值守运维；管理员可在网页「设置中心 → 运行与诊断」中自检媒体工具、查看部署建议、导出 OpenAPI 3.1 接口契约并一键清理可重建预览缓存。
- 网页分享使用容器配置的 HTTPS 访问地址，接收设备需要能访问该地址并信任证书。

## 可选的 iPhone 接收器

主相册可以单独启动。[接收器镜像](../Dockerfile.transfer)用 `backup` 配置启用。先选定一种模式。

| 模式 | 何时选用 | Compose 文件 |
| --- | --- | --- |
| 仅接收 | 只需接收器保存上传原件并核验独立副本 | `docker-compose.yml` |
| 自动入库 | 还要将原件、实况配对和相册归属交给主相册 | 同时加载 [主文件](../docker-compose.yml) 和 [共享收件箱配置](../docker-compose.ingest.yml) |

**已有自动入库部署升级前**，请保留原主存储、备份卷、共享目录、目标标识和授权信息，所有更新和重启命令都要继续加载两个文件。先确认原规则使用的容器内路径。示例用 `/ingest-inbox`，自定义路径请保持原挂载和已登记路径一致。只设了目标或宿主机收件箱却没有加载共享配置时，接收器拒绝启动。更新服务端与接收器镜像，单独覆盖网页和主服务构建产物无法更新接收器。

准备以下宿主机目录。Compose 会拒绝代建缺失的根目录。

| 环境变量 | 要求 |
| --- | --- |
| `LUMINA_TRANSFER_PRIMARY_DIR` | 已挂载、可读写，存放上传原件、回执和分片 |
| `LUMINA_TRANSFER_BACKUP_DIR` | 另一文件系统的独立备份根，确认它与主存储的物理设备独立 |
| `LUMINA_TRANSFER_EXPORT_HOST_DIR` | 仅自动入库需要。独立于主存储、备份卷和图库，两个服务都要能读写 |

首次启动时，接收器完成挂载检查后可在可写的备份根中创建 `objects/`。已有只读副本必须带有可读的 `objects/`。请另行安排备份任务把主存储中的 `objects/<SHA-256>` 复制到独立卷的同名位置。接收器只核验副本，挂载成功不等于备份完成。运行中如果换盘或替换挂载根目录，请先停写并核对原件与目标，再重启接收器以重新检查挂载。

保留上文主相册的变量，在受信任的运行环境提供至少 32 个字符的独立随机令牌 `LUMINA_TRANSFER_TOKEN`。如需登录后自动发现，主服务还需要 `LUMINA_TRANSFER_ENDPOINT`，两端使用相同的 `LUMINA_TRANSFER_PAIRING_KEY`。可按[配对设置](uploads.md)改用私有文件。不要把令牌或配对密钥写进仓库、命令历史、截图或聊天记录。

### 仅接收

不设置收件箱和目标标识。以下预检不启动监听或创建对象目录。

```sh
docker compose --profile backup config --quiet
docker compose --profile backup build lumina-transfer
docker compose --profile backup run --rm --no-deps lumina-transfer node nas/server.mjs --check
docker compose --profile backup up -d --build --wait
docker compose --profile backup ps
```

### 自动入库

在主相册和接收器配置相同的 `LUMINA_TRANSFER_INBOX_KEY`。建议用密码管理器生成 32 字节随机数的十六进制编码，单独保存到两个服务的私有环境中。Compose 使用同一个项目的环境配置。此密钥须与上传令牌、配对密钥分开，切勿写入收件箱、手机、配对码或版本库。仅接收模式无需配置。

#### 现有部署升级顺序

1. 暂停所有设备的新配对、上传、自动备份和空间释放。保持原目标不变，等待在途请求完成，让旧版相册处理完待入库清单，核对收到的文件。仅接收模式可以略过收件箱相关步骤。
2. 先停止旧接收器，再停止旧主相册。保留存储、备份、挂载路径、目标标识、设备登记库、配对凭据和手机队列。给两个服务配置独立的收件箱共享密钥，停服期间将两端一起升级。换密钥也应先排空队列并同步更新两端。
3. 仍暂停配对和上传，先启动新版主相册，确认规则与目标，再启动新版接收器。不要让旧相册消费新版队列，也不要向旧接收器发送新版主相册签发的 `lb2` 令牌。
4. 两端就绪后升级每台手机应用，再开放配对。测试连接，核对共享目录与目标。若需后台会话，先[查询并核对公钥指纹](#后台上传公钥与恢复)。用合成照片验证上传、入库、独立副本及抽样恢复，确认后恢复自动备份。旧设备凭据的迁移期限见[登录后配对](../mobile/README.md#可选的登录后配对)。

新版会拒收旧清单，未签名或损坏的历史回执显示为待核实。保留原件，重新提交对应备份并确认入库和独立备份后，再使用空间释放。若提示目标不符，请恢复原收件箱规则并核对目标标识，避免将遗留原件导入其他图库。

原生部署使用早期文字目标名、独立 HTTPS 启动器或仍有未完成上传时，请在重启前按[旧接收器迁移与回退](nas-legacy-recovery.md)保全分片并离线对账。

**原件暂缺时**，在首次重启前按[延期续传](nas-legacy-recovery.md#延期续传)建立独立保全目录并记录原配对期限。普通分片仍可能在 48 小时后回收。旧接收器不提供延期保护，单独升级手机不能保留服务器分片。原设备收到 `409 upload_deferred` 后，等管理员核验完整原件并批准，再手动重试该项。

启用延期续传时，每个主存储只运行一个可写接收器。切换或回退前先暂停设备访问并停掉原接收器，禁止两个实例同时写入同一主存储或共享队列。回退到旧版时按[隔离回退步骤](nas-legacy-recovery.md#回退)核验配对期限、撤销和分片保全，确认兼容后再开放访问。

Compose 默认不挂载延期续传材料。启用时请在仓库之外的私有 Compose 覆盖文件中为 `lumina-transfer` 显式传入 `LUMINA_TRANSFER_DEFERRED_KEY` 和 `LUMINA_TRANSFER_DEFERRED_UPLOADS`，只读挂载保全目录，批准后再只读挂载批准文件。数组中的绝对路径使用容器内路径。以后每次启动或更新均需加载这份配置和已有的共享收件箱配置。勿在日志中打印环境变量或完整渲染配置。

若投递途中断电，接收器重启时会核对投递日志、目标和文件身份。已确认归属但尚未完成投递的文件会移到收件箱的 `.lumina-transfer/.recovered-<UUID>/`，其中可能只有部分数据。请从手机重试，逐项核对入库结果、完整原件和独立副本后，再由管理员处理隔离文件。对于旧版遗留的 `.lumina-export-*` 标记、缺失日志或被替换的文件，请保留现场，先检查原挂载、目标和密钥。不要直接删除标记或把残件当作普通照片导入。

两端时钟请保持同步，允许的偏差为 15 秒。大文件核验可能耗时接近半小时，请将受信任的反向代理读取超时设为至少 1,800 秒。证明超时或无法验证时，手机需重新核验。

#### 首次部署

首次配置先设置 `LUMINA_TRANSFER_EXPORT_HOST_DIR`，只启动主相册。在网页「手机备份与入库」创建并启用规则，源目录选 `/ingest-inbox`，选择正式图库与目标文件夹。已有规则可继续使用。

```sh
docker compose -f docker-compose.yml -f docker-compose.ingest.yml up -d --build --wait lumina-photo
```

在「配对手机」选择自动入库和该规则，生成配对信息。在部署环境设置页面给出的 `LUMINA_TRANSFER_TARGET_ID`，核对令牌与手机一致。Compose 自动向两个容器挂入同一个宿主机目录。不要将宿主机路径填入手机或容器里的收件箱规则。

```sh
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup config --quiet
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup build lumina-transfer
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup run --rm --no-deps lumina-transfer node nas/server.mjs --check
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup up -d --build --wait
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup ps
```

两种模式的端口均只发布到宿主机 `127.0.0.1:18370`。手机访问需要受信任的 HTTPS 反向代理。容器健康检查会验证备份挂载和已配置的目标绑定，不替代共享收件箱检查。请按[入库步骤](uploads.md)测试连接，并用合成照片分别核对接收、入库、独立副本和抽样恢复。

### 后台上传公钥与恢复

仅接收和自动入库均可使用。更新源码不会自动部署到 NAS 或手机。先按[升级顺序](#现有部署升级顺序)更新接收器，原生部署请保留完整的 `mobile/nas/`，包括 `sealedUploads.mjs`。旧客户端和旧系统任务仍可能发送未经应用加密的原件，请等待旧请求结束，再在新版手机上[核对指纹并开启后台会话](../mobile/README.md#后台会话传输)。

**查询指纹。** 新版接收器正常启动时会尝试在主存储根目录生成缺失的 `.lumina-sealed-upload.key`。预检 `--check` 和查询 `--sealed-fingerprint` 均不会生成密钥。请在 NAS 本机、使用原部署的运行账号和环境，按部署方式选择一条命令。Compose 命令从项目根目录执行，接收器容器须在运行。

```sh
# Compose 仅接收
docker compose --profile backup exec -T lumina-transfer node nas/server.mjs --sealed-fingerprint

# Compose 自动入库
docker compose -f docker-compose.yml -f docker-compose.ingest.yml --profile backup exec -T lumina-transfer node nas/server.mjs --sealed-fingerprint

# 原生 Node.js，在 mobile/ 目录执行
node --env-file=.env nas/server.mjs --sealed-fingerprint
```

将输出的完整 64 位十六进制 SHA-256 公钥指纹通过可信渠道交给设备使用者核对。不要发送密钥文件。命令读取磁盘上的密钥，若文件在运行中更改，请先停写，核实变更并重启接收器后再核对。容器健康检查通过并不能确认后台上传公钥可用。

**代理配置。** 上传路径必须直达接收器，不得重定向。保留 `/v1/bound/` 路径和接收器返回的 `X-Lumina-Server-ID`、`X-Lumina-Target-ID`。手机通过带配对凭据和目标标识的 `POST /v1/bound/sealed` 取得一次性票据。随后的 `PUT /v1/bound/sealed/<ticket>` 只上传密文，请保留准确的 `Content-Length`，允许每次最多 16 MiB 加 28 字节，勿为该请求添加 `Authorization`、上述两个标识头或 `X-Chunk-SHA256`。避免在日志中记录票据。票据只保存在签发进程的内存中，两个请求需到达同一接收器。重启后旧票据失效，可从手机队列重试。

**保管和恢复。** 私钥位于 `LUMINA_TRANSFER_INBOX` 根目录，Compose 对应宿主机 `LUMINA_TRANSFER_PRIMARY_DIR`、容器内 `/transfer-primary`。请单独加密备份该隐藏文件，另存已核实的公钥指纹。仅复制 `objects/` 不包含私钥。不要将私钥放入图库、共享收件箱、配对码或版本库。它只用于后台上传，独立于 HTTPS 证书、配对密钥和收件箱共享密钥。接收器在写入原件前解密并核验，已有原件的读取不依赖这把密钥。

- **恢复原身份**时，先停接收器并确认原主存储挂载。首次重启前从可信备份恢复原文件，保留原接收器标识、目标和设备登记库。私钥须为同一文件系统上的普通文件，由接收器运行账号拥有，权限为 `0600`，不得使用符号链接或多重硬链接。核对原指纹后再恢复传输。
- **计划轮换或无法恢复原密钥**时，暂停各设备上传，停接收器并核实挂载。将旧文件移到受保护的隔离位置，保留其他身份和数据文件。重新启动后接收器会尝试生成新密钥。备份新密钥，每台设备独立核对新指纹后再恢复后台传输。疑似泄露时不要恢复旧密钥。
- **指纹异常或读取失败**时，暂停上传，核实挂载、运行账号、权限和换钥记录。已有文件损坏时接收器不会自动覆盖，后台上传功能会停用。确认接收器可信后，可暂时关闭手机的后台会话，使用支持目标绑定的普通 HTTPS 上传。
