# NexLink 开发规范与指南 (Development Guide)

## 一、开发环境要求

* **操作系统**：Windows 10 / 11 64-bit
* **Node.js**：>= 20.0.0
* **包管理器**：npm >= 10.0.0

---

## 二、代码风格与架构纪律

1. **严格 TypeScript 类型安全**：
   * 严禁在核心逻辑中滥用 `any`；
   * 所有数据模型与前后端通信载荷均需在 `src/shared/types.ts` 和 `src/shared/ipc-events.ts` 中完成类型定义。

2. **模块职责隔离**：
   * `src/services`：只能包含纯 TypeScript 逻辑，严禁直接依赖 Electron 主进程 API 或 React UI 状态，确保 100% 具备单测能力。
   * `src/main`：负责系统级交互（Mihomo 进程控制、Windows 注册表系统代理、系统托盘、文件持久化）。
   * `src/renderer`：负责 UI 表现，通过 `window.nexlinkAPI` 调用主进程功能。

3. **安全准则**：
   * 严禁在主进程拼接未经校验的命令字符串执行 Shell；
   * 监听地址必须严格遵循最小权限原则（如未开启局域网共享时，仅监听 `127.0.0.1`）；
   * 任何可能涉及不可逆改动的写入操作必须具备原子性（`.tmp` 写入后原子替换，并维护 `.bak` 副本）。

---

## 三、常用命令速查

```bash
# 安装依赖
npm install
node scripts/prepare-mihomo.mjs

# 启动开发服务器与 Electron 应用
npm run dev

# 默认运行常规组
npm test
npm run test:loopback
npm run test:system -- --list

# 执行 TypeScript 静态类型检查
npm run typecheck

# 构建生产版本安装包
npm run build
```

## 四、Windows 离线规则验收

默认配置使用 `geoip.metadb` 和 `geosite.dat`。两份二进制文件随 Git 检出，打包白名单只收录这两份规则库和目录外的 `resources/rules-manifest.json`。开发机上已有的 `Country.mmdb`、`ASN.mmdb`、`geoip.dat` 仍可保留在本地。用户运行目录中的在线更新继续按运行库版本和备份策略处理。

1. 在 Windows 上安装依赖并准备 Mihomo 后运行 `npm run verify:rules -- --offline`。脚本校验源码清单，向空目录同步两份数据库，按默认设置和空节点列表生成配置，再执行 `mihomo -t`。仅在预检配置中把规则下载地址指向本机回环，防止联网补库掩盖缺失。预检不启动代理或 TUN。
2. `npm run build` 在编译前检查文件和摘要。`npm run dist` 打包后自动执行 `npm run verify:packages`。该命令使用 electron-builder 的 7-Zip 从 Setup 和 Portable 中分别提取内核、清单和规则目录，核对内核及规则摘要，拒绝额外文件，再分别做空目录预检。可用 `npm run verify:packages -- <目录>` 指定产物位置。
3. 缺失或摘要不匹配时，从同一版本恢复文件和清单后重试。主动升级内置库时先核实来源，更新二进制及清单中的完整 SHA-256。GeoIP 版本取自库内元数据，GeoSite DAT 无可比较的构建时间，使用 `snapshot-` 加摘要前 12 位标识快照。运行上述检查后将清单与对应文件一起提交。

## 五、分组运行测试

| 命令 | 使用范围 |
| --- | --- |
| `npm test` 或 `npm run test:unit` | 安装依赖后可用普通权限离线运行。测试进程拦截 Node 的网络连接、监听、DNS 查询和子进程启动。使用模拟接口，无需下载 Mihomo 或启动 Electron。 |
| `npm run test:loopback` | Windows 上的本机 HTTP、端口、真实内核预检和生命周期、临时 Electron 配置等。需准备内核、两份随包规则和 Electron。生命周期测试模拟系统代理、服务、端口清理和 TUN 路由操作。 |
| `npm run test:system` | 由 CI 和发布流程调用的独立 Windows 作业执行，覆盖注册表还原、ACL、Windows 服务、TUN 和安装卸载脚本检查。开发机和自托管执行器会被拒绝。 |

各命令追加 `-- --list` 只列文件。按文件运行时使用所属组，例如 `npm run test:loopback -- tests/core/mihomo-live-process.test.ts`。新增 `tests/**/*.test.ts` 必须在 [分组清单](../tests/groups.json)中登记一次。混合测试按所需最高权限分组。组内按文件串行运行，临时目录随本次运行清理。

### Windows 状态对照和异常退出

在 PowerShell 7 中单独执行 `./scripts/test-state.ps1` 可只读查看代理、网卡、DNS、路由和服务状态的摘要。虚拟网卡的 IPv6 链路本地地址可能自行变化，单列为 `LinkLocalIPv6`。摘要用于比较，不包含可用于回写的原始值。

[系统测试作业](../.github/workflows/system-tests.yml)先保存基线，再启动测试。注册表测试键和 ACL 测试目录使用本次作业的随机标识。即使测试进程异常退出或超时，独立清理步骤仍会检查并清理这两处残留，将 `before.json`、`after.json` 和 `diff.json` 保存到 `system-test-state`，保留 7 天。残留、清理失败或状态变化都会使作业失败。其他系统级变化由作业结束时销毁一次性虚拟机一并丢弃。若执行器本身中断，可能无法上传报告。

本机可用 `npm run test:loopback -- tests/test-recovery.test.ts` 演练异常退出。该用例只用临时文件模拟注册表和受保护目录。
