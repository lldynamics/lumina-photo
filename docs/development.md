# 开发与本地验证

[返回快速开始](../README.md)

## 优先验证的三条路径

首次运行先在仓库根目录执行 `npm run install:all`。修复缺陷时优先增加能复现原问题的用例，再执行对应的本地检查。涉及数据写入的测试使用合成数据和独立临时目录。

| 路径 | 关键检查 | 本地命令 |
| --- | --- | --- |
| 浏览 | 时间轴导航、灯箱权限、扫描与搜索更新 | `npm run test:web:gallery` |
| 上传 | 网页队列、实况配对、重试、入库回执 | `npm run test:roundtrip` 和 `npm run test:nas` |
| 备份 | 原片身份、恢复预览、清理保护 | `npm run test:server -- tests/backup_identity_regression.test.ts tests/backup_cleanup_flow.test.ts tests/storage_policy.test.ts` |

iOS 客户端的上传、抽样读回和空间释放另见[移动端本地验证](../mobile/README.md#本地验证)。真实 NAS、物理设备和跨卷操作需要单独验收。

## 静态检查与构建

- `npm run lint` 检查服务端、Web、共享模块、接收器和脚本，包含 React Hooks 顺序与依赖以及空异常处理检查。Web 使用 [React Effect Event](https://react.dev/reference/react/useEffectEvent) 读取非触发条件的最新数据，要求 React 19.2 或更高的 19.x。
- `npm run format:check` 对[文件清单](../scripts/check-format.mjs)中的新增模块和拆分代码运行 Prettier，避免整体格式化历史代码。扩大范围时同时补充清单。
- `npm run lint:swift` 使用 SwiftLint 严格检查 iOS 和 macOS 托盘的生产代码。规则见 [SwiftLint 配置](../.swiftlint.yml)。
- `npm run build:ios` 在装有 Xcode 的 macOS 上核对文件归属，按通用 iOS 设备编译主应用和两个扩展。可用 `LUMINA_IOS_DERIVED_DATA` 指定独立构建目录。此检查不签名、不安装应用、不启动模拟器。
- `npm run audit` 通过 npm 注册表审计前后端锁文件，包括开发依赖。需联网。
- `npm test` 先隔离运行规模测试和桌面托盘，再运行其余服务端测试、网页测试及上传往返测试。普通失败会汇总并以非零状态退出。手动中断会终止后续任务。

## 离线检查 CI 配置

[工作流](../.github/workflows/ci.yml)保留原有矩阵和测试，增加 ESLint、Prettier、SwiftLint、npm 审计、未签名 iOS 构建和 CodeQL 检查。[Dependabot 配置](../.github/dependabot.yml)覆盖服务端和 Web 的 npm 依赖、GitHub Actions 与 Docker 镜像。安装 actionlint 后可运行 `actionlint .github/workflows/ci.yml` 在本机校验工作流，无需启用 GitHub Actions。

工作流引用按上游的完整提交固定，分别对应 [checkout 7.0.1](https://github.com/actions/checkout/commit/3d3c42e5aac5ba805825da76410c181273ba90b1)、[setup-node 7.2.0](https://github.com/actions/setup-node/commit/8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce) 和 [CodeQL Action 4.39.7](https://github.com/github/codeql-action/commit/536ab0cf61cdc964bbc218ac93b5274e7c297b2c)。更新时请重新核对发布版本、运行环境和哈希。

CodeQL 使用[手动构建](https://docs.github.com/en/code-security/code-scanning/creating-an-advanced-setup-for-code-scanning/codeql-code-scanning-for-compiled-languages)分析 Swift，另行检查 JavaScript、TypeScript 和 Python。根据[分析步骤配置](https://github.com/github/codeql-action/blob/536ab0cf61cdc964bbc218ac93b5274e7c297b2c/analyze/action.yml)关闭了 SARIF 和数据库上传，汇总仅输出数量。请将 [Dependabot 配置](https://docs.github.com/en/code-security/dependabot/dependabot-version-updates/configuration-options-for-the-dependabot.yml-file)与 Actions 分开管理。

## 排查可恢复的错误

服务端使用 `LUMINA_LOG_LEVEL=debug`，同一类回退操作每个进程只报告一次。脚本和独立接收器可设置 `NODE_DEBUG=lumina`。Web 开发模式可在控制台查看调试输出。Service Worker 可在其调试上下文中临时设置 `self.LUMINA_DEBUG = true`。这些补充诊断只传静态操作名，请勿传入原始异常、路径或凭据。

## 开发与测试命令

本机回归会先单独运行 10 万条分桶测试，避免与其他测试争用处理器。月度统计会按当前可见范围和筛选条件复用最近 8 组结果，每组最多 2400 个月。图库、目录权限或关联内容改变后重新统计。浏览器性能面板中的 `lumina.timeline.firstVisibleThumbnail` 从时间轴请求开始计时，止于首个可见缩略图触发加载事件。复用已加载图片时可能不会产生新样本。
```bash
npm run install:all    # 安装前后端依赖
npm run typecheck      # 运行服务端与前端 TypeScript 静态类型检查
npm run build          # 原子化编译服务端与按需拆包前端静态资源
npm run build:desktop  # 生成 dist/desktop-dev 下的 macOS 开发版或 Linux 桌面启动器与图标资源
# 打包前从独立核验过的发行材料取得 bin/node 和 ffmpeg-static/ffmpeg 两个可执行文件的 SHA-256。
# 分别通过 LUMINA_RELEASE_NODE_SHA256、LUMINA_RELEASE_FFMPEG_SHA256 提供，不能使用压缩包的摘要。
npm run package:macos -- /path/to/node-distribution  # 从干净提交生成 Apple Silicon 下载包
npm run desktop:install # 将桌面应用快捷方式安装到 ~/Applications 或 ~/.local/share/applications
npm test               # 运行全部服务端与前端自动化测试（在本机回归通过后才推送，保持 GitHub Actions 禁用）
node scripts/check-upload-roundtrip.mjs # 用网页队列、临时图库与真实 multipart 编解码验证重名、部分重试、查重和历史
(cd server && node --import tsx ../web/benchmarks/upload.mts) # 测量 1 万和 10 万项队列规划、恢复匹配及 10 GiB 合成分片哈希
npm run benchmark:timeline # 临时生成 10 万条索引，串行测量分桶、编码和中文搜索的中位数及 P95
BENCH_SCAN=0 npm run benchmark:contention # 对照组，只运行时间线搜索和条目查询
BENCH_SCAN=0 BENCH_DISTINCT=1 BENCH_ROUNDS=70 npm run benchmark:contention # 每轮排除一张照片，验证筛选结果变化时的实际读库成本
npm run benchmark:contention # 在临时图库并发运行照片扫描、缩略图生成、时间线搜索和条目查询
(cd server && node --import tsx benchmarks/backup-limit.mts) # 独立验证接近 2 GiB 的数据库备份、解压完整性和超限拒绝，临时目录需预留至少 12 GiB
(cd server && node --import tsx benchmarks/export-large.mts) # 在临时图库生成 100001 份小型 JPEG，分批导出并逐文件比对，运行可能需要数小时
npm run test:server    # 仅运行服务端单元、性能与安全回归测试
npm run test:web       # 运行网页工具和组件交互测试
npm run test:nas       # 运行独立上传接收器测试与主服务桥接契约校验
npm run test:ios-core  # 运行 LuminaCore Swift Package XCTest 套件（macOS）
npm run test:desktop   # 运行 Linux 桌面托盘单元测试
npm start              # 启动生产服务并自动显示系统菜单栏 / 托盘图标
npm run start:headless # 以纯命令行无托盘模式启动
```

时间轴基准中的 `monthly buckets` 每轮清除应用层月度统计，仍会执行完整 SQL 汇总。`repeated monthly buckets` 衡量重复查询。两组都使用同一连接，未清空 SQLite 页面缓存和系统文件缓存。`p50Ms` 与 `p95Ms` 为实际耗时。环境支持时同时记录线程 CPU 时间、最慢样本的上下文切换和主要缺页次数，便于区分查询执行和系统等待。

混合负载测试在 10 万条合成记录中搜索「旅行」，同时扫描 256 张生成的 JPEG。预热一次后默认执行 24 轮，每轮并发两个相同请求，下一轮提高最小文件大小。设置 `BENCH_ROUNDS` 可延长搜索阶段。建议按对照、扫描、扫描、对照的顺序分别启动新进程，并对比各次输出的 `sha256`。

- 默认所有原始文件都是 3,000,000 字节。尽管每轮的 HTTP 缓存键不同，默认各轮均返回相同的 99,990 项。只读工作线程在同一数据库快照内查找范围内最小或最大的实际文件大小，包含实况照片的配对视频。阈值改变但有效边界、其余查询条件、权限、分组和条目上限都相同时，可复用最近一份不超过 2 MiB 的完整结果。其他连接提交写入后该缓存失效，工作线程退出时释放缓存。每轮都逐字节核对结果。
- 设置 `BENCH_DISTINCT=1` 后，测试会调整合成文件大小，让每轮比上一轮少一张照片。计时后通过前台查询分别核对每轮的数量和完整二进制摘要。对比相同轮数下的 `sequenceSha256` 可检查顺序和布局是否一致。两种模式都会检查已生成的缩略图数量。

输出中的 `coldMs` 包含首次查询的启动开销，`firstPairMs` 是开始测量后第一对请求的耗时，`searchPair` 统计同一轮两个搜索全部完成的耗时，`probe` 从每次定时器预定触发时刻计到单条照片信息返回，包含事件循环排队时间。`scanMs` 计到图库扫描结束，`readyMs` 计到待处理缩略图全部生成，`peakMiB` 为采样到的进程常驻内存峰值。测试使用进程内请求，不计网络传输和界面渲染。

扫描准备写入时，会给已发出的时间轴读取留出最多 250 毫秒，从发出请求开始计算，同一次读取跨批次不重复计时。扫描最后一次核对文件期间，新到的时间轴请求共用最多 8 毫秒的等待时间。超时后继续处理，若图库版本已变化会重新读取。这两个时间仅限制主动等待，不限制查询本身的耗时。

默认保留首次查询、第一对请求和最慢一对请求的分段计时（`coldWorker`、`firstPair`、`slowestPair`）。`reads` 和 `fullHits` 分别统计预热后工作线程的实际读取和完整结果复用次数，含写入冲突后的重试。`slowestProbe` 将最慢单条查询拆为定时器延迟与请求处理时间，可能和最慢搜索发生在不同轮次。

设置 `BENCH_TRACE=1` 可在标准错误中逐轮输出 `search-pair`，也可以同时启用长测监测。下面两条命令分别测试无扫描对照和带扫描的长序列。

```bash
BENCH_TRACE=1 BENCH_SCAN=0 npm run benchmark:contention
BENCH_TRACE=1 BENCH_ROUNDS=800 LUMINA_PERF_INTERVAL_MS=1000 npm run benchmark:contention
```

每轮的 `worker` 记录消息排队 `queue`、大小探测 `sizeProbe`、读取 `read`、编码 `encode` 和结果送达 `delivery`。复用时记录 `fullHit` 或 `summaryHit`，省略未执行的阶段。`ms` 包含等待，`cpuMs` 仅统计该线程实际使用的处理器时间，不能相加。`mainCpuMs`、上下文切换和缺页次数也可能包含同一时段的扫描与单条查询。

## 长测性能监测

设置 `LUMINA_PERF_INTERVAL_MS=3000` 后，服务每 3 秒向标准错误输出一条 `lumina-perf` JSON。默认关闭，只接受 1000–60000 毫秒的整数。长测请将日志写入容量充足的目录并定期轮转。监测记录只含汇总指标，标准错误中可能混有其他应用日志。

- `cpuPct` 按一个逻辑核心为 100% 计算，`hostCpuPct` 是整机占用率。`loopUtil`、`loopP99Ms` 和 `loopMaxMs` 反映主事件循环，延迟采样分辨率为 10 毫秒。
- `phases` 记录次数、累计耗时、最大耗时和线程 CPU 毫秒数。队列等待 `workerQueue`、大小探测 `sizeProbe`、汇总或完整结果复用 `summaryHit` / `fullHit`、工作线程读取 `workerRead`、编码 `workerEncode` 和回传 `workerReturn` 分开记录。读取可能包含候选构建 `matchBuild` 和汇总 SQL `summarySql`，不可相加。分页 SQL 见 `pageSql`，事务 `transaction` 包括回调。缺少线程 CPU 计数时返回 `null`。
- `fsReadOps` 和 `fsWriteOps` 是系统报告的块操作增量，部分平台始终为零。`walBytes` 表示 WAL 文件大小。Linux 可读取 `/proc/self/io` 时，`io` 提供进程累计读写字节。macOS 可用下面的命令附加进程采样器（需要 clang），每 3 秒输出累计的 `readBytes`、`writtenBytes` 和 `pageIns`。以 `at` 毫秒时间戳对齐，取相邻样本差值。

```bash
cd server
LUMINA_PERF_INTERVAL_MS=3000 BENCH_ROUNDS=100 node --import ./benchmarks/macos-io.mjs --import tsx benchmarks/contention.mts 2>perf.log
```
