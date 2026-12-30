/**
 * NexLink 全局共享核心数据类型定义 (Unified Proxy & Subscription Schema)
 */

export type ThemeMode = 'system' | 'dark' | 'light';

export type ProtocolType =
  | 'vless'
  | 'vmess'
  | 'ss'
  | 'ssr'
  | 'trojan'
  | 'hysteria'
  | 'hysteria2'
  | 'tuic'
  | 'wireguard'
  | 'anytls'
  | 'snell'
  | 'ssh'
  | 'mieru'
  | 'http'
  | 'socks5';

export interface VlessConfig {
  uuid: string;
  flow?: string;
  encryption?: string;
  network?: 'tcp' | 'ws' | 'grpc' | 'h2' | 'xhttp' | 'splithttp';
  security?: 'none' | 'tls' | 'reality';
  sni?: string;
  alpn?: string[];
  fingerprint?: string;
  skipCertVerify?: boolean;
  reality?: {
    publicKey: string;
    shortId?: string;
    spiderX?: string;
  };
  ws?: {
    path?: string;
    headers?: Record<string, string>;
  };
  grpc?: {
    serviceName?: string;
  };
  h2?: {
    path?: string;
    host?: string[];
  };
  xhttp?: {
    path?: string;
    host?: string;
    mode?: string;
  };
}

export interface VmessConfig {
  uuid: string;
  alterId?: number;
  cipher?: string;
  network?: 'tcp' | 'ws' | 'grpc' | 'h2' | 'xhttp' | 'splithttp';
  security?: 'none' | 'tls';
  sni?: string;
  alpn?: string[];
  fingerprint?: string;
  skipCertVerify?: boolean;
  ws?: {
    path?: string;
    headers?: Record<string, string>;
  };
  grpc?: {
    serviceName?: string;
  };
  h2?: {
    path?: string;
    host?: string[];
  };
  xhttp?: {
    path?: string;
    host?: string;
    mode?: string;
  };
}

export interface ShadowsocksConfig {
  cipher: string;
  password: string;
  plugin?: string;
  pluginOpts?: string | Record<string, any>;
}

export interface ShadowsocksRConfig {
  cipher: string;
  password: string;
  protocol: string;
  protocolParam?: string;
  obfs: string;
  obfsParam?: string;
}

export interface TrojanConfig {
  password: string;
  sni?: string;
  alpn?: string[];
  network?: 'tcp' | 'ws' | 'grpc';
  skipCertVerify?: boolean;
  fingerprint?: string;
  ws?: {
    path?: string;
    headers?: Record<string, string>;
  };
  grpc?: {
    serviceName?: string;
  };
}

export interface HysteriaConfig {
  auth?: string;
  up?: string | number;
  down?: string | number;
  protocol?: string;
  obfs?: string;
  sni?: string;
  alpn?: string[];
  skipCertVerify?: boolean;
  ports?: string;
  fastOpen?: boolean;
}

export interface Hysteria2Config {
  auth: string;
  sni?: string;
  alpn?: string[];
  fingerprint?: string;
  skipCertVerify?: boolean;
  obfs?: string;
  obfsPassword?: string;
  up?: string | number;
  down?: string | number;
  ports?: string;
}

export interface TuicConfig {
  uuid: string;
  password?: string;
  congestionController?: string;
  udpRelayMode?: string;
  sni?: string;
  alpn?: string[];
  skipCertVerify?: boolean;
  disableSni?: boolean;
  reduceRtt?: boolean;
  heartbeatInterval?: number;
}

export interface WireGuardConfig {
  privateKey: string;
  publicKey?: string;
  ip: string;
  ipv6?: string;
  presharedKey?: string;
  reserved?: number[];
  mtu?: number;
  peers?: Array<{
    publicKey: string;
    endpoint: string;
    allowedIps?: string[];
  }>;
}

export interface AnyTlsConfig {
  password: string;
  sni?: string;
  alpn?: string[];
  fingerprint?: string;
  skipCertVerify?: boolean;
  idleSessionCheckInterval?: number;
  idleSessionTimeout?: number;
  minIdleSession?: number;
}

export interface SnellConfig {
  psk: string;
  version?: number;
  obfs?: string;
  obfsHost?: string;
}

export interface SshConfig {
  username: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  hostKey?: string[];
  hostKeyAlgorithms?: string[];
}

export interface MieruConfig {
  username: string;
  password: string;
  transport?: string;
  multiplexing?: string;
  portRange?: string;
}

export interface HttpProxyConfig {
  username?: string;
  password?: string;
  tls?: boolean;
  sni?: string;
  skipCertVerify?: boolean;
  headers?: Record<string, string>;
}

export interface Socks5ProxyConfig {
  username?: string;
  password?: string;
  tls?: boolean;
  skipCertVerify?: boolean;
}

export type ProtocolConfig =
  | { type: 'vless'; config: VlessConfig }
  | { type: 'vmess'; config: VmessConfig }
  | { type: 'ss'; config: ShadowsocksConfig }
  | { type: 'ssr'; config: ShadowsocksRConfig }
  | { type: 'trojan'; config: TrojanConfig }
  | { type: 'hysteria'; config: HysteriaConfig }
  | { type: 'hysteria2'; config: Hysteria2Config }
  | { type: 'tuic'; config: TuicConfig }
  | { type: 'wireguard'; config: WireGuardConfig }
  | { type: 'anytls'; config: AnyTlsConfig }
  | { type: 'snell'; config: SnellConfig }
  | { type: 'ssh'; config: SshConfig }
  | { type: 'mieru'; config: MieruConfig }
  | { type: 'http'; config: HttpProxyConfig }
  | { type: 'socks5'; config: Socks5ProxyConfig };

export type DownloadMode = 'standard' | 'light';
export type DownloadEnd = 'limit' | 'window' | 'complete' | 'core' | 'invalid' | 'selection'
  | 'timeout' | 'tunnel' | 'transfer' | 'response' | 'content' | 'encoding' | 'insufficient' | 'cancelled';

export interface DownloadTest {
  testedAt: number;
  mode: DownloadMode;
  end: DownloadEnd;
  source?: string;
  status?: number;
  attempts: number;
  sampleBytes: number;
  sampleMs: number;
  delayMethod?: ProxyNode['delayMethod'];
}

export interface DownloadResult {
  downloadSpeed: number;
  downloadTest: DownloadTest;
}

export type SpeedTestProgress = DownloadResult & { nodeId: string; runId?: number };

export interface ProxyNode {
  id: string;
  name: string;
  type: ProtocolType;
  server: string;
  port: number;
  delayMethod?: 'TCP' | 'ICMP' | 'CONNECT';
  delayTestedAt?: number;
  delay?: number; // 未测速时必须为 undefined
  downloadSpeed?: number; // 下载速度 (字节/秒，-1 表示测速失败，undefined 表示未测速)
  downloadTest?: DownloadTest;
  isAlive?: boolean;
  country?: string;
  countryCode?: string;
  group?: string;
  subscriptionId?: string; // 归属订阅 ID
  protocolConfig?: ProtocolConfig['config'];
  rawUri?: string;
  rawConfig?: Record<string, any>;
}

export interface SubscriptionUserInfo {
  upload?: number; // 字节
  download?: number; // 字节
  total?: number; // 字节
  expire?: number; // 时间戳 (秒)
  expireDate?: string; // 格式化到期日期 (如 2026-12-31)
}

export type IpProtocol = 'auto' | 'http' | 'https' | 'socks5';
export type IpImport =
  | { mode: 'proxy'; protocol: IpProtocol; auth: 'none' | 'inline' | 'shared'; username?: string; password?: string }
  | { mode: 'template'; templateId: string; useListPort: boolean };

export interface IpListSummary {
  count: number;
  duplicates: number;
  invalid: number;
  hasCredentials: boolean;
}

export interface IpSourcePreview extends IpListSummary {
  previewId: string;
}

// 仅记录未识别行的复核信息，不保存账号、密码、备注或可重新导入的旧配置。
export interface IpDetectionReview {
  previousCount: number;
  previousUpdatedAt?: string;
  entries: { address: string; retainedProtocol?: Exclude<IpProtocol, 'auto'> }[];
}

export type IpReviewPage = IpDetectionReview & { page: number; pages: number };

export interface ProfileItem {
  id: string;
  name: string;
  type: 'remote' | 'local';
  url?: string;
  sourceRevision?: number; // 仅在来源变化时递增，旧记录按 0 处理
  filePath?: string;
  managedCache?: { fileName: string; stamp: string }; // 仅由主进程创建。旧记录无标记时保留文件
  rawContent?: string;
  ipImport?: IpImport;
  skippedEndpoints?: number;
  retainedEndpoints?: number;
  ipReview?: IpDetectionReview;
  nodesSourceRevision?: number; // 已生效节点所属的来源版本，修改 URL 后不能沿用旧协议
  nodeCount: number;
  updatedAt: string;
  lastUpdateAt?: number; // 绝对毫秒时间戳 (Date.now())，彻底消除时区解析差导致的虚假超时
  lastCheckAt?: number;  // 最后一次拉取尝试时间戳 (含失败退避)
  status: 'ok' | 'partial' | 'updating' | 'applying' | 'error' | 'pending';
  failureStage?: 'fetch' | 'parse' | 'detect' | 'cancelled' | 'apply';
  lastAppliedAt?: number; // 运行中的内核确认该订阅版本的时间
  canRetryApply?: boolean; // 仅本次会话保留待应用节点
  errorMessage?: string;
  autoUpdateInterval?: number; // 分钟
  enabled?: boolean; // 是否启用聚合
  active?: boolean;  // 是否为当前活动订阅
  userInfo?: SubscriptionUserInfo; // 订阅流量与到期信息
  nodes?: ProxyNode[]; // 该订阅抓取到的原始节点列表
}

// 刷新进度只能携带状态字段，不包含节点、订阅地址或认证配置。
export type SubscriptionProgress = Pick<ProfileItem,
  'id' | 'sourceRevision' | 'status' | 'lastCheckAt' | 'failureStage' | 'errorMessage' | 'canRetryApply'
>;

export interface ParseError {
  line?: number;
  raw: string;
  error: string;
}

export interface ParseResult {
  success: boolean;
  format: 'uri-list' | 'base64-blob' | 'clash-yaml' | 'mihomo-yaml' | 'v2ray-json' | 'sing-box-json' | 'unknown';
  nodes: ProxyNode[];
  errors: ParseError[];
  totalParsed: number;
}

export interface SystemProxyConfig {
  enabled: boolean;
  server: string;
  bypass: string;
}

export type CoreLifecycleState = 'stopped' | 'starting' | 'running' | 'stopping';

export interface CoreStatus {
  running: boolean;
  state?: CoreLifecycleState;
  version: string;
  mixedPort: number;
  apiPort: number;
  uptime: number;
  mode: 'rule' | 'global' | 'direct';
  coreRunMode?: 'service' | 'sidecar';
  tunActive?: boolean;
  error?: string;
}

export interface TunServiceStatus {
  installed: boolean;
  running: boolean;
  reachable: boolean;
  version?: string;
  uwpLoopback?: boolean;
  coreRunning?: boolean;
  corePid?: number;
  error?: string;
}

export interface WintunDriverStatus {
  ready: boolean;
  dllPath: string;
  size: number;
  arch: string;
}

export interface TunCheckStatus {
  isAdmin: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  serviceReady: boolean;
  mode: 'service' | 'admin' | 'none';
  canEnableTun: boolean;
  message?: string;
}

export interface DailyTrafficRecord {
  up: number;   // 当日累计上传字节
  down: number; // 当日累计下载字节
}

export interface TrafficHistoryData {
  daily: Record<string, DailyTrafficRecord>; // key: 本地日期 YYYY-MM-DD
  totalUp: number;   // 历史总累计上传字节
  totalDown: number; // 历史总累计下载字节
}

export interface TrafficPeriodSummary {
  todayUp: number;
  todayDown: number;
  sevenDayUp: number;
  sevenDayDown: number;
  thirtyDayUp: number;
  thirtyDayDown: number;
  totalUp: number;
  totalDown: number;
}

export interface TrafficStats {
  up: number;         // 字节/秒
  down: number;       // 字节/秒
  upTotal: number;    // 累计上传字节
  downTotal: number;  // 累计下载字节
  summary?: TrafficPeriodSummary; // 今日 / 7日 / 30日 / 累计统计
}

export interface ProxyChain {
  id: string;
  name: string;
  nodeIds: string[]; // 节点 ID 序列，顺序为：[前置入口节点, ..., 落地出口节点]
  enabled: boolean;
  createdAt?: number;
}

export interface AppSettings {
  theme: ThemeMode;
  systemProxy: boolean;
  tunMode: boolean;
  tunStack?: 'mixed' | 'gvisor' | 'system';
  autoLaunch: boolean;
  silentStart: boolean;
  autoUpdate?: boolean; // 后台自动检测并下载更新，完成后弹窗提示安装
  autoCheckUpdate?: boolean; // 兼容旧开关：启动与运行时是否自动检查更新
  lastCheckUpdateAt?: number; // 上次成功检查更新时间戳
  githubRepo?: string; // 绑定的 GitHub 仓库全称 (如 owner/repo)
  mixedPort: number;
  apiPort: number;
  allowLan: boolean;
  ipv6?: boolean;
  logLevel: 'debug' | 'info' | 'warning' | 'error';
  logLevelMigrated?: boolean;
  mode?: 'rule' | 'global' | 'direct';
  dns?: {
    enable?: boolean;
    nameservers?: string[];
    fallbacks?: string[];
    enhancedMode?: 'fake-ip' | 'redir-host';
  };
  customRules?: string[];
  proxyChains?: ProxyChain[];
  bypassList?: string;
  customBg?: string;
  customFg?: string;
}

export interface AppInfo {
  name: string;
  version: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
}


export interface LogItem {
  id: string;
  time: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

export interface UwpAppItem {
  sid: string;
  displayName: string;
  packageFamilyName: string;
  isExempt: boolean;
}

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseDate?: string;
  releaseNotes?: string;
  downloadUrl?: string;
  assetName?: string;
  assetSize?: number;
  expectedSha256?: string;
  actualSha256?: string;
  htmlUrl?: string;
  isPrerelease?: boolean;
  error?: string;
}

export interface UpdateDownloadProgress {
  status: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  percent?: number;
  transferred?: number;
  total?: number;
  speed?: number; // bytes/s
  savePath?: string;
  error?: string;
  updateInfo?: UpdateInfo;
}
