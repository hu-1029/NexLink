import { useEffect, useMemo, useState } from 'react';
import { Clipboard, Sparkles } from 'lucide-react';
import { Button } from '../../components/common/Button';
import { Modal } from '../../components/common/Modal';
import { useProfileStore } from '../../store/useProfileStore';
import { useProxyStore } from '../../store/useProxyStore';
import { IP_DETECTION_LIMIT_MS } from '../../../shared/constants';
import type { IpImport, IpListSummary, IpProtocol, IpSourcePreview, ProfileItem } from '../../../shared/types';
import {
  inputKind, IP_PREVIEW_EXPIRED, readIpList, readIpListAsync, summarizeIpList, validateIpImport,
  type ImportFormat, type ParsedIpList,
} from '../../../services/importer/ip-port';

const field = 'w-full min-w-0 rounded-xl border border-slate-200/70 dark:border-white/10 bg-white dark:bg-[#181c26] text-slate-900 dark:text-slate-100 px-3 py-2.5 outline-none focus:ring-2 focus:ring-blue-500/30';
const label = 'block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5';
const protocols = ['auto', 'http', 'https', 'socks5'] as const;

function lastProtocol(): IpProtocol {
  const saved = localStorage.getItem('ipImport.protocol');
  return protocols.find(p => p === saved) ?? 'auto';
}

type Props = {
  intervals: { label: string; minutes: number }[];
  onClose: () => void;
};

type DetectionProgress = { done: number; total: number; started: number; paused: boolean };

function DetectionStatus({ progress }: { progress: DetectionProgress }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const { done, total, started, paused } = progress;
  const elapsed = Math.max(0, Math.floor((now - started) / 1000));
  const remaining = Math.max(0, IP_DETECTION_LIMIT_MS / 1000 - elapsed);
  const estimate = done && elapsed ? Math.ceil(elapsed * (total - done) / done) : undefined;
  const hint = paused ? '已暂停分配新地址，上限仍计时'
    : estimate === undefined ? '正在估算剩余时间'
    : estimate > remaining ? '按当前速度可能超时' : `预计还需 ${estimate} 秒`;
  return (
    <div className="space-y-1 text-slate-600 dark:text-slate-300">
      <div className="flex justify-between tabular-nums">
        <span>已处理 {done} / {total}</span>
        <span>已用 {elapsed} 秒 · 距上限 {remaining} 秒</span>
      </div>
      <progress className="w-full h-1.5 accent-blue-600" value={done} max={total} />
      <p>{hint}</p>
    </div>
  );
}

function useIpList(text: string) {
  const largeText = text.length >= 256 * 1024 ? text : '';
  const [completed, setCompleted] = useState<{ text: string; list: ParsedIpList }>();
  const smallList = useMemo(() => text && !largeText ? readIpList(text) : null, [text, largeText]);
  useEffect(() => {
    setCompleted(undefined);
    if (!largeText) return;
    const controller = new AbortController();
    void readIpListAsync(largeText, controller.signal).then(list => {
      if (list && !controller.signal.aborted) setCompleted({ text: largeText, list });
    });
    return () => controller.abort();
  }, [largeText]);
  return completed?.text === largeText ? completed.list : smallList;
}

export function AddSubscriptionModal({ onClose, intervals }: Props) {
  const nodes = useProxyStore(state => state.nodes);
  const addSubscription = useProfileStore(state => state.addSubscription);
  const [source, setSource] = useState('');
  const [name, setName] = useState('');
  const [interval, setIntervalMinutes] = useState(1440);
  const [format, setFormat] = useState<ImportFormat>('auto');
  const [mode, setMode] = useState<IpImport['mode']>('proxy');
  const [protocol, setProtocol] = useState(lastProtocol);
  const [authChoice, setAuth] = useState<'none' | 'inline' | 'shared'>();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [templateId, setTemplate] = useState(() => localStorage.getItem('ipImport.template') || '');
  const [useListPort, setUseListPort] = useState(true);
  const [sourcePreview, setSourcePreview] = useState<IpSourcePreview | null>(null);
  const [recount, setRecount] = useState<{ previewId: string; options: IpImport; summary: IpListSummary }>();
  const [regular, setRegular] = useState<{ count: number; protocols: string[]; firstNodeName?: string }>();
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState<DetectionProgress>();
  const [error, setError] = useState('');

  const text = useMemo(() => source.trim(), [source]);
  const kind = useMemo(() => inputKind(text, format), [text, format]);
  const listText = kind === 'text' && format !== 'standard' ? text : '';
  const list = useIpList(listText);
  const parsing = !!listText && !list;
  const showIp = kind === 'text' ? format === 'ip-port' || !!list?.detected : !!sourcePreview;
  const template = nodes.find(n => n.id === templateId);
  const initial = list?.summary ?? sourcePreview;
  const auth = authChoice ?? (initial?.hasCredentials || kind !== 'text' ? 'inline' : 'none');
  // 统一认证和无认证都会忽略逐行凭据。预览不需要把输入的账号密码发送给主进程。
  const previewAuth = auth === 'inline' ? 'inline' : 'none';
  const previewOptions = useMemo<IpImport>(() => mode === 'proxy'
    ? { mode, protocol, auth: previewAuth }
    : { mode, templateId, useListPort },
  [mode, protocol, previewAuth, templateId, useListPort]);
  const missingTemplate = showIp && mode === 'template' && !template;
  const localSummary = useMemo(() => showIp && list && !missingTemplate
    ? summarizeIpList(list, previewOptions, template?.port) : null,
  [showIp, list, missingTemplate, previewOptions, template?.port]);
  // 选项变化后立即停用旧统计，防止在新结果到达之前确认导入。
  const currentRecount = recount && recount.previewId === sourcePreview?.previewId && recount.options === previewOptions;
  const summary = currentRecount ? recount.summary : localSummary;
  const waiting = parsing || (!!sourcePreview && !missingTemplate && !summary);

  useEffect(() => {
    if (!sourcePreview || missingTemplate) return;
    let cancelled = false;
    const { previewId } = sourcePreview;
    window.nexlinkAPI.subscriptions.previewIpOptions(previewId, previewOptions).then(value => {
      if (cancelled) return;
      if (value) setRecount({ previewId, options: previewOptions, summary: value });
      else {
        setSourcePreview(null);
        setError(IP_PREVIEW_EXPIRED);
      }
    }).catch(() => {
      if (cancelled) return;
      setSourcePreview(null);
      setError('统计失败，请检查母节点和导入设置后重新读取。');
    });
    return () => { cancelled = true; };
  }, [sourcePreview, previewOptions, missingTemplate]);

  useEffect(() => {
    if (!text || kind !== 'text' || showIp || parsing) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const value = await window.nexlinkAPI.subscriptions.previewParse(text);
        if (!cancelled) setRegular(value);
      } catch {
        if (!cancelled) setError('预览失败，请检查内容和文件大小。');
      }
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [text, kind, showIp, parsing]);

  function resetPreview() {
    setRegular(undefined);
    setSourcePreview(null);
    setRecount(undefined);
    setError('');
  }

  function changeSource(value: string) {
    resetPreview();
    setSource(value);
    setAuth(undefined);
    setUsername('');
    setPassword('');
  }

  async function paste() {
    try {
      const value = await navigator.clipboard.readText();
      if (value) changeSource(value);
    } catch {
      setError('读取剪贴板失败，请在输入框内按 Ctrl+V 粘贴。');
    }
  }

  function suggestion() {
    if (kind === 'file') return text.split(/[\\/]/).pop() || '本地文件';
    if (kind === 'remote') return (showIp ? 'IP 订阅' : '远程订阅') + ' (' + new URL(text).hostname + ')';
    if (showIp) return (mode === 'template' ? '优选 IP' : '代理池') + ' (' + (summary?.count ?? 0) + ')';
    if (regular?.count === 1) return regular.firstNodeName || '自定义节点';
    return regular?.count ? '自定义节点集 (' + regular.count + ')' : '自定义订阅源';
  }

  async function submit() {
    if (!text || busy || waiting || missingTemplate) return;
    setError('');
    let unsubscribe: (() => void) | undefined;
    try {
      const sub: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'> = {
        name: (name.trim() || suggestion()).slice(0, 100),
        type: kind === 'remote' ? 'remote' : 'local',
        ...(kind === 'remote' ? { url: text, autoUpdateInterval: interval }
          : kind === 'file' ? { filePath: text } : { rawContent: text }),
      };
      if (kind !== 'text' && format !== 'standard' && !sourcePreview) {
        setBusy('读取订阅中');
        const detected = await window.nexlinkAPI.subscriptions.previewSource(sub, format === 'ip-port');
        if (detected) {
          setSourcePreview(detected);
          return;
        }
      }
      if (showIp) {
        if (summary?.count === 0) throw new Error('没有有效地址，请检查 IP 和端口。');
        if (mode === 'template' && !template) throw new Error('请选择已有的母节点。');
        sub.ipImport = validateIpImport(mode === 'proxy' && auth === 'shared'
          ? { mode, protocol, auth, username, password } : previewOptions);
      }
      if (showIp && mode === 'proxy' && protocol === 'auto') {
        setBusy('识别代理协议中');
        unsubscribe = window.nexlinkAPI?.subscriptions.onImportProgress((done, total) => {
          setProgress(prev => ({ done, total, started: prev?.started ?? Date.now(), paused: prev?.paused ?? false }));
        });
      } else setBusy('正在导入');
      await addSubscription(sub, sourcePreview?.previewId);
      if (showIp) {
        if (mode === 'proxy') localStorage.setItem('ipImport.protocol', protocol);
        else localStorage.setItem('ipImport.template', templateId);
      }
      onClose();
    } catch (err) {
      if (err instanceof Error && err.message.includes(IP_PREVIEW_EXPIRED)) resetPreview();
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : '导入失败');
    } finally {
      unsubscribe?.();
      setProgress(undefined);
      setBusy('');
    }
  }

  async function pauseImport() {
    if (!progress) return;
    const paused = !progress.paused;
    if (await window.nexlinkAPI.subscriptions.pauseImport(paused)) {
      setProgress(prev => prev && { ...prev, paused });
    }
  }

  const candidates = mode === 'proxy' && protocol === 'auto';
  const merged = summary && initial ? summary.duplicates - initial.duplicates : 0;
  const status = parsing ? '正在解析列表…'
    : missingTemplate ? '请选择母节点以统计地址'
    : waiting ? '正在按当前设置统计…'
    : summary
    ? `共 ${summary.count + summary.duplicates + summary.invalid} 行 · ${candidates ? '候选' : '有效'} ${summary.count} · 重复 ${summary.duplicates} · 无效 ${summary.invalid}`
    : !text ? '自动识别格式，去重后导入'
    : kind === 'remote' ? '远程订阅，确认后读取内容'
    : kind === 'file' ? '本地配置文件，确认后读取'
    : regular ? (regular.count ? `已识别 ${regular.count} 个节点 · ${regular.protocols.join('/')}` : '未识别到有效节点')
    : '正在识别…';

  return (
    <Modal isOpen onClose={() => { if (!busy) onClose(); }} title="添加订阅源或直接导入节点"
      footer={<>
        {progress && progress.done < progress.total && (
          <Button variant="outline" onClick={pauseImport}>{progress.paused ? '继续识别' : '暂停识别'}</Button>
        )}
        {busy && (showIp || busy === '读取订阅中')
          ? <Button variant="outline" onClick={() => window.nexlinkAPI.subscriptions.cancelImport()}>
              {busy === '读取订阅中' ? '停止读取' : '停止识别'}
            </Button>
          : <Button variant="outline" onClick={onClose} disabled={!!busy}>取消</Button>}
        <Button type="submit" form="add-subscription" loading={!!busy}
          disabled={!text || waiting || missingTemplate || summary?.count === 0}>
          {busy || (kind !== 'text' && format === 'ip-port' && !sourcePreview ? '读取并预览' : '确认添加与导入')}
        </Button>
      </>}>
      <form id="add-subscription" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <fieldset disabled={!!busy} className="flex flex-col gap-4 text-xs min-w-0" onChange={() => setError('')}>
          <div>
            <div className="flex items-center justify-between mb-2">
              <label htmlFor="subscription-source" className="font-bold text-slate-700 dark:text-slate-300">
                订阅链接 / 节点链接 / IP + 端口 / 配置文件
              </label>
              <button type="button" onClick={paste} className="flex items-center gap-1 text-blue-600 dark:text-blue-400 font-semibold">
                <Clipboard className="w-3.5 h-3.5" />读取剪贴板
              </button>
            </div>
            <textarea id="subscription-source" rows={4} required spellCheck={false} value={source}
              onChange={e => changeSource(e.target.value)}
              placeholder="粘贴订阅链接、节点分享链接、Base64、YAML 或本地文件路径。IP 列表每行一个，例如 192.0.2.1:8080 或 [2001:db8::1]:443"
              className={field + ' font-mono leading-relaxed resize-none bg-slate-50 dark:bg-white/5'} />
            <div className="mt-2 flex gap-2 justify-between items-center">
              <span aria-live="polite" className={`flex gap-1 items-center text-[11px] ${summary?.count || regular?.count ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}`}>
                <Sparkles className="w-3.5 h-3.5 shrink-0" />{status}
              </span>
              <select aria-label="订阅格式" value={format}
                onChange={e => { resetPreview(); setFormat(e.target.value as ImportFormat); }}
                className="px-2 py-1.5 shrink-0 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#181c26] text-blue-600 dark:text-blue-400 font-semibold cursor-pointer">
                <option value="auto">{format === 'auto' && showIp ? 'IP + 端口（自动）' : '自动识别'}</option>
                <option value="standard">常规订阅</option>
                <option value="ip-port">IP + 端口</option>
              </select>
            </div>
          </div>

          {merged > 0 && <p className="text-slate-500 dark:text-slate-400">
            {mode === 'template' ? (useListPort ? '沿用母节点配置' : '沿用母节点配置和端口') : '应用当前协议和认证设置'}后，额外合并了 {merged} 行重复地址。
          </p>}
          {summary?.count === 0 && <p className="text-rose-600 dark:text-rose-400">
            请每行填写一个有效地址，例如 192.0.2.1:8080，端口范围为 1–65535。
          </p>}
          {showIp && (
            <div className="flex flex-col gap-3 p-3 rounded-2xl bg-blue-50/60 dark:bg-blue-500/5 border border-blue-100 dark:border-blue-400/15 animate-in fade-in duration-150">
              <div className="flex bg-slate-200/60 dark:bg-white/5 rounded-xl p-1">
                {(['proxy', 'template'] as const).map(item => (
                  <button key={item} type="button" aria-pressed={mode === item} onClick={() => { setMode(item); setError(''); }}
                    className={`py-2 flex-1 font-bold rounded-lg transition-colors ${mode === item ? 'bg-white dark:bg-[#222b3b] text-blue-600 dark:text-blue-400 shadow-sm' : 'text-slate-500 dark:text-slate-400'}`}>
                    {item === 'proxy' ? '普通代理' : '优选 IP'}
                  </button>
                ))}
              </div>
              {mode === 'proxy' ? <>
                <div className="grid grid-cols-2 gap-3">
                  <label><span className={label}>代理协议</span>
                    <select className={field} value={protocol} onChange={e => setProtocol(e.target.value as IpProtocol)}>
                      {protocols.map(p => <option key={p} value={p}>{p === 'auto' ? '自动探测' : p.toUpperCase()}</option>)}
                    </select>
                  </label>
                  <label><span className={label}>账号认证</span>
                    <select className={field} value={auth} onChange={e => setAuth(e.target.value as typeof auth)}>
                      <option value="none">无认证</option>
                      <option value="inline">节点自带认证</option>
                      <option value="shared">统一账号密码</option>
                    </select>
                  </label>
                </div>
                {auth === 'shared' && <div className="grid grid-cols-2 gap-3">
                  <input aria-label="账号" className={field} required placeholder="账号" autoComplete="off" maxLength={1024} value={username} onChange={e => setUsername(e.target.value)} />
                  <input aria-label="密码" className={field} required placeholder="密码" type="password" autoComplete="new-password" maxLength={1024} value={password} onChange={e => setPassword(e.target.value)} />
                </div>}
                <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  {protocol === 'auto' ? `仅探测未标协议的地址，同一地址在本轮内复用结果。未识别的地址会跳过。每批限时 ${IP_DETECTION_LIMIT_MS / 1000} 秒，超时或停止将丢弃本轮结果。已知协议时可选 HTTP、HTTPS 或 SOCKS5 跳过探测。` : '未标协议的地址使用所选协议，已有协议前缀的按原协议导入。'}
                  {auth === 'inline' && ' 支持 IP:端口:账号:密码 或 账号:密码@IP:端口。'}
                  {auth === 'shared' && ' 请只对可信来源使用统一账号密码。'}
                </p>
                {progress && <DetectionStatus progress={progress} />}
              </> : <>
                <label><span className={label}>母节点模板</span>
                  <select className={field} value={template?.id || ''} required onChange={e => setTemplate(e.target.value)}>
                    <option value="">{nodes.length ? '请选择已有节点' : '请先导入母节点'}</option>
                    {nodes.map(node => <option key={node.id} value={node.id}>{node.name} · {node.type.toUpperCase()}</option>)}
                  </select>
                </label>
                <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200">
                  <input type="checkbox" checked={useListPort} onChange={e => setUseListPort(e.target.checked)} />
                  使用列表中的端口{!useListPort && template && `（当前使用母节点端口 ${template.port}）`}
                </label>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">沿用母节点的认证、SNI、Host、路径和 TLS 配置。请仅使用可信的 IP 来源。</p>
              </>}
            </div>
          )}

          <label><span className={label}>订阅显示名称（可选，留空自动命名）</span>
            <input className={field} maxLength={100} value={name} placeholder={text ? suggestion() : '例如：专线 VIP 订阅'} onChange={e => setName(e.target.value)} />
          </label>
          {(kind === 'remote' || !text) && <label><span className={label}>自动更新周期</span>
            <select className={field} value={interval} onChange={e => setIntervalMinutes(Number(e.target.value))}>
              {intervals.map(opt => <option key={opt.minutes} value={opt.minutes}>{opt.label}</option>)}
            </select>
          </label>}
          {error && <p role="alert" className="text-rose-600 dark:text-rose-400 break-words">{error}</p>}
        </fieldset>
      </form>
    </Modal>
  );
}
