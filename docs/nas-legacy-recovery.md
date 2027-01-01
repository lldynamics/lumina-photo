# 旧接收器迁移与回退

适用于早期使用文字目标名的原生接收器。NAS 更新包内含 `mobile/nas/`、主相册和离线数据库工具。标准 `Dockerfile.transfer` 沿用 HTTP 入口，执行本文的原生 HTTPS 和离线命令时使用完整更新包或对应版本的源码。以下步骤需要可信、私有的存储和同一时间点的恢复副本。命令中的路径由管理员在本机指定。不要把数据、凭据或输出明细放进代码仓库。

## 重启之前

1. 先在不同卷保全 `.chunks`，包括会话元数据、每片内容和摘要。接收器启动或下一次分片初始化可能回收超过 48 小时的任务。保留手机原件及原配对，暂停空间释放、配对和自动备份。
2. 保持收件箱和规则不变，处理完待入库清单。先停接收器，等相册扫描结束再停相册。等复制任务追平，核实两卷对象。记录生产接收器看到的收件箱绝对路径、原目录 inode、原目标名、规则 ID 和清单数。另行保存迁移前已核实的规则源身份 `source_identity`、目标图库 ID 和目标文件夹原值。复制目录会产生不同的 inode。
3. 保存部署程序、运行镜像、启动校验配置、图库和收件箱、应用数据、两个对象库、设备登记及撤销、目标身份、配对凭据、主令牌和各类密钥。保存原始文件权限、修改时间与挂载关系。将完整加密副本保存到另一台设备，恢复口令分开保管。用[离线快照工具](data-and-recovery.md#离线恢复和升级回退)核验数据库，在全新目录演练恢复。不要单独复制运行中使用 WAL 的数据库主文件。

### 有未完成的分片

在仅当前账号可访问的副本上运行。输入是单个会话或仅含一个会话的目录，文件和目录分别使用 0600 和 0700。输出须为尚不存在的新主目录，放在保全目录和 `.chunks` 之外的独立私有目录中。原件暂缺时省略 `--original`，此时只能证明已收到的部分。

```sh
node mobile/nas/recoverChunks.mjs verify "$SESSION_COPY"
node mobile/nas/recoverChunks.mjs restore "$SESSION_COPY" "$NEW_PRIMARY" --original "$PRIVATE_ORIGINAL"
```

核验原登记库、会话所属设备及原件摘要。演练中将所需的原身份、登记库和独立备份卷与恢复的主目录配套使用。由原设备重新初始化并核对已收到的编号，只补缺片。合并后核对完整摘要、入库、独立副本和抽样恢复。不要把不完整会话当成已备份的原件。

## 离线核对历史清单

所有输入均指向离线副本。相册数据库与设备登记库必须处于干净关闭状态。旧图库路径使用 `/project/Photos`，`PROJECT_COPY` 指向包含 `Photos` 的项目副本。先确认真实目录中的存储卷、设备、图库及规则确实保持不变。

```sh
node mobile/nas/legacyReceiptAudit.mjs \
  --primary "$PRIMARY_COPY" --backup "$BACKUP_COPY" --inbox "$INBOX_COPY" \
  --legacy-path "$OLD_CONTAINER_PATH" --legacy-inode "$OLD_INODE" --legacy-label "$OLD_LABEL" \
  --catalog "$COLD_DATABASE" --watcher "$WATCHER_ID" --project-root "$PROJECT_COPY" \
  --expected "$EXPECTED_COUNT" --details "$PRIVATE_REPORT"
```

默认严格核对请求编号。若旧表后加的 `request_id` 整组为 SQL NULL，可显式追加 `--allow-pre-request-id`，逐项核验图库、实况配对和双卷内容。此类清单单列在 `contentOnly`，历史请求身份依然未验证。混合缺失、冲突、孤立绑定、待处理投递或损坏文件都须先处理。退出码 1 表示对账未通过，2 表示输入或执行失败。每次使用新的明细路径。

### 同一目标保留旧身份

仅适用于原接收器、原收件箱目录、原图库及原规则。原目录须位于有稳定文件系统标识的 Linux 卷上，支持 ext、XFS、Btrfs 和 OpenZFS，接收器环境需要 GNU `stat` 及 `/proc`。用迁移前独立保存的记录核实 `OLD_SOURCE_IDENTITY` 的完整值（含卷标识和 inode）。按下例从原始规则计算 `OLD_TARGET_LABEL`，根目录使用空字符串。不要用待验数据库中的当前值替代独立记录。

```sh
OLD_TARGET_LABEL=$(node --input-type=module -e '
  import {createHash} from "node:crypto";
  const [watcher,library,folder]=process.argv.slice(1);
  console.log(createHash("sha256").update(JSON.stringify([Number(watcher),Number(library),folder])).digest("hex"));
' -- "$WATCHER_ID" "$OLD_LIBRARY_ID" "$OLD_TARGET_FOLDER")
```

将独立的 `LUMINA_TRANSFER_INBOX_KEY` 通过私有环境提供给核验工具。复查离线命令，选用新的明细路径，按需保留 `--allow-pre-request-id`，追加以下参数。

```sh
--expected-source-identity "$OLD_SOURCE_IDENTITY" \
--expected-target-label "$OLD_TARGET_LABEL" \
--continuity-out "$NEW_PRIVATE_FILE"
```

输出路径必须在图库、收件箱、主副存储和数据库目录之外，父目录归运行账号独占。确认 `continuityCreated` 为真后，妥善保存该文件。它绑定原目标、历史清单和签发时的设备登记及撤销状态，不授予上传、读取或清理权限。签发后的新增设备和撤销需要另行备份并在恢复时逐条核对。

在新版接收器上配置同一签名密钥、相册当前规则给出的 `LUMINA_TRANSFER_TARGET_ID` 和 `LUMINA_TRANSFER_CONTINUITY_FILE`。最后一项指向只读挂载的 0600 私有文件，所在目录 0700。接收器会核验卷身份，按当前路径、inode、服务器身份和规则重算两个目标编号。清单、登记库或原凭据缺失时先停机核对，禁止新建空库代替。换卷、换目录、换规则或缺少可信原始记录时，按新目标重新核对、配对和选择备份范围，保留原始历史记录。

历史确认仍为待核验。原配对需重新证明上传权限，同名设备不能接管旧记录。未绑定设备的旧记录不能凭设备名称分配给新账号。已有绑定必须由相册实时确认，回收站、已清除或无法验证的记录不自动重投。新的确认记录单独保存于 `.renewed-manifests/`，备份时一并保留。禁止据离线核验结果释放手机空间。

在 iOS 上保持自动备份暂停，使用原配对，在「上传」中暂时关闭「仅传增量（跳过本机已同步项）」，选择原资源手动提交。仅刷新回执或运行增量备份可能跳过旧记录。核实新回执、相册内容和独立副本后恢复原设置。若提示历史归属冲突或绑定已清除，单独核对该项，勿改动历史归属来消除提示。

轮换收件箱签名密钥前暂停投递，保全新旧清单、设备登记和全部待处理请求。离线签发只读取迁移前的纯旧版副本，禁止从当前混合目录删除新清单来凑数。用可信的原始记录在隔离环境重新核对和签发，新旧服务同步切换密钥之前验证新文件及最新撤销状态。旧密钥失密时，不能依赖旧签名恢复信任。旧确认需重新核验。

## 原生 HTTPS 与切换

保留现有接收器配置，设置 `LUMINA_TRANSFER_TLS_CERT`、`LUMINA_TRANSFER_TLS_KEY` 为 PEM 文件绝对路径，设置 `LUMINA_TRANSFER_TLS_HOSTNAME` 为配对域名。明确核对 `LUMINA_TRANSFER_HOST`、`LUMINA_TRANSFER_PORT` 和可访问网络。默认仅监听回环地址。原生 HTTPS 入口无需额外 HTTP 跳转。

```sh
node mobile/nas/httpsServer.mjs --check
node mobile/nas/httpsServer.mjs
```

接收器每小时或收到 `SIGHUP` 后重新读取证书。证书续期需另行安排，优先只读挂载专用证书目录，避免原子替换后单文件挂载仍指向旧文件。检查新连接实际提供的证书。若启动器固定了入口摘要，先核验更新包的 `SHA256SUMS.txt`，再同步更新启动器的对应摘要。

先启动相册并核验升级前快照和数据库版本，再检查接收器配置、启动接收器，最后升级手机。按[后台上传公钥与恢复](nas.md#后台上传公钥与恢复)单独保存私钥和指纹。用合成照片测试新旧写入、重定向拒绝、续传、入库及恢复。

## 回退

出现目标、指纹、权限、摘要或数据关联异常时立即暂停写入，先停接收器。旧相册存在首次扫描中途停止导致实况解配的风险，等扫描正常结束并核对配对数量后再停服。保全新数据，用升级窗口的原始快照恢复到**新目录**。保留匹配的旧版程序、旧接收器、旧队列、登记库与凭据，逐条核对窗口后的新增、撤销和修改。不得用旧程序打开已升级的库，也不得让新旧服务同时管理同一批原件。确认完整性、外键、相册、媒体、实况配对、标签和入库绑定后再开放写入。
