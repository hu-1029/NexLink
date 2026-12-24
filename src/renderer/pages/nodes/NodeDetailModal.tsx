import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Copy, Edit3, FileCode2, Save } from 'lucide-react';
import { DownloadResultView, testedTime } from './DownloadResultView';
import { Modal } from '../../components/common/Modal';
import { Button } from '../../components/common/Button';
import { showToast } from '../../components/common/Toast';
import { nodeToMihomoYaml, nodeToShareUri } from '../../../services/converter/uri-serializer';
import type { ProxyNode } from '../../../shared/types';

interface NodeDetailModalProps {
  node: ProxyNode | null;
  onClose: () => void;
  onNodeUpdated: (node: ProxyNode) => void;
  onCopyExport: (content: string, successMsg: string) => Promise<void>;
  onUpdateNode: (
    id: string,
    patch: {
      name?: string;
      server?: string;
      port?: number;
      protocolConfig?: Record<string, any>;
    }
  ) => Promise<{ success: boolean; error?: string; node?: ProxyNode }>;
}

/**
 * 节点详情查看、参数编辑与分享链接/YAML 导出模态窗
 */
export const NodeDetailModal: React.FC<NodeDetailModalProps> = ({
  node,
  onClose,
  onNodeUpdated,
  onCopyExport,
  onUpdateNode,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState('');
  const [editServer, setEditServer] = useState('');
  const [editPort, setEditPort] = useState('');
  const [editProtoJson, setEditProtoJson] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setIsEditing(false);
    setEditError(null);
  }, [node?.id]);

  const handleStartEdit = useCallback(() => {
    if (!node) return;
    setEditName(node.name);
    setEditServer(node.server);
    setEditPort(String(node.port));
    setEditProtoJson(JSON.stringify(node.protocolConfig || {}, null, 2));
    setEditError(null);
    setIsEditing(true);
  }, [node]);

  const handleSave = useCallback(async () => {
    if (!node) return;
    const trimmedName = editName.trim();
    const trimmedServer = editServer.trim();
    const portNum = Number(editPort.trim());
    if (!trimmedName) {
      setEditError('节点名称不能为空');
      return;
    }
    if (!trimmedServer || /\s/.test(trimmedServer)) {
      setEditError('服务器地址不能为空且不能包含空白字符');
      return;
    }
    if (!/^\d+$/.test(editPort.trim()) || portNum < 1 || portNum > 65535) {
      setEditError('端口号必须为 1-65535 的整数');
      return;
    }

    let parsedProto: Record<string, any>;
    try {
      const rawParsed = editProtoJson.trim() ? JSON.parse(editProtoJson) : {};
      if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
        setEditError('协议参数必须为合法的 JSON 对象');
        return;
      }
      parsedProto = rawParsed as Record<string, any>;
    } catch (err: any) {
      setEditError(`协议参数 JSON 语法错误: ${err?.message || '请检查格式'}`);
      return;
    }

    const prevProto = (node.protocolConfig || {}) as Record<string, any>;
    const protoPatch: Record<string, any> = { ...parsedProto };
    for (const oldKey of Object.keys(prevProto)) {
      if (!Object.prototype.hasOwnProperty.call(parsedProto, oldKey)) {
        protoPatch[oldKey] = undefined;
      }
    }

    setIsSaving(true);
    setEditError(null);
    try {
      const res = await onUpdateNode(node.id, {
        name: trimmedName,
        server: trimmedServer,
        port: portNum,
        protocolConfig: protoPatch,
      });
      if (!res.success) {
        setEditError(res.error || '保存节点修改失败');
        return;
      }
      if (res.node) {
        onNodeUpdated(res.node);
      }
      setIsEditing(false);
      showToast({
        type: 'success',
        title: '节点配置已保存',
        message: '已持久化更新；若为当前活跃节点已同步热重载',
      });
    } finally {
      setIsSaving(false);
    }
  }, [editName, editPort, editProtoJson, editServer, node, onNodeUpdated, onUpdateNode]);

  if (!node) return null;

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={isEditing ? `编辑节点: ${node.name}` : `节点详情: ${node.name}`}
      maxWidth="lg"
      footer={
        isEditing ? (
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              variant="secondary"
              size="md"
              onClick={() => {
                setIsEditing(false);
                setEditError(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={isSaving}
              icon={<Save className="w-3.5 h-3.5" />}
              onClick={() => void handleSave()}
            >
              保存修改
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 w-full flex-wrap">
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="md"
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  try {
                    const uri = nodeToShareUri(node);
                    void onCopyExport(uri, `已复制「${node.name}」的分享链接`);
                  } catch (err: any) {
                    showToast({
                      type: 'error',
                      title: '生成分享链接失败',
                      message: err?.message || '节点缺少必要参数',
                    });
                  }
                }}
              >
                复制分享链接
              </Button>
              <Button
                variant="secondary"
                size="md"
                icon={<FileCode2 className="w-3.5 h-3.5" />}
                onClick={() => {
                  try {
                    const yamlText = nodeToMihomoYaml(node);
                    void onCopyExport(yamlText, `已复制「${node.name}」的 Mihomo YAML`);
                  } catch (err: any) {
                    showToast({
                      type: 'error',
                      title: '导出 YAML 失败',
                      message: err?.message || '节点配置无效',
                    });
                  }
                }}
              >
                复制 YAML
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="md"
                icon={<Edit3 className="w-3.5 h-3.5" />}
                onClick={handleStartEdit}
              >
                编辑
              </Button>
              <Button variant="primary" size="md" onClick={onClose}>
                关闭
              </Button>
            </div>
          </div>
        )
      }
    >
      {isEditing ? (
        <div className="flex flex-col gap-3 text-xs">
          {editError && (
            <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-600 dark:text-rose-400 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{editError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-3">
              <label className="block text-slate-500 dark:text-slate-400 font-medium mb-1">
                节点名称
              </label>
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="输入节点名称"
                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-slate-500 dark:text-slate-400 font-medium mb-1">
                服务器地址
              </label>
              <input
                type="text"
                value={editServer}
                onChange={(e) => setEditServer(e.target.value)}
                placeholder="域名或 IP 地址"
                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-slate-800 dark:text-slate-100 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>
            <div>
              <label className="block text-slate-500 dark:text-slate-400 font-medium mb-1">
                端口 (1-65535)
              </label>
              <input
                type="number"
                min={1}
                max={65535}
                value={editPort}
                onChange={(e) => setEditPort(e.target.value)}
                placeholder="443"
                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-slate-800 dark:text-slate-100 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-500 dark:text-slate-400 font-medium">
                协议参数 (JSON · {node.type.toUpperCase()})
              </label>
              <span className="text-[11px] text-slate-400">修改后将自动同步重生成分享链接</span>
            </div>
            <textarea
              value={editProtoJson}
              onChange={(e) => setEditProtoJson(e.target.value)}
              rows={10}
              spellCheck={false}
              className="w-full p-3 rounded-xl bg-slate-50 dark:bg-black/30 border border-slate-200/80 dark:border-white/10 text-slate-800 dark:text-slate-200 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-xs font-mono">
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 grid grid-cols-2 gap-3.5">
            <div>
              <span className="text-slate-400 block text-xs">协议类型</span>
              <span className="font-bold text-slate-800 dark:text-slate-200 uppercase mt-0.5 block">
                {node.type}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-xs">上次延迟 {node.delayMethod}</span>
              <span
                className={`font-bold mt-0.5 block ${
                  node.delay && node.delay > 0 ? 'text-emerald-500' : 'text-rose-500'
                }`}
              >
                {node.delay === undefined
                  ? '未测速'
                  : node.delay < 0
                  ? '延迟测试失败'
                  : `${node.delay} ms`}
              </span>
              {node.delay !== undefined && <span className="text-[11px] text-slate-400">{testedTime(node.delayTestedAt)}</span>}
            </div>
            <div>
              <span className="text-slate-400 block text-xs">服务器地址</span>
              <span className="text-slate-800 dark:text-slate-200 mt-0.5 block">{node.server}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-xs">目标端口</span>
              <span className="text-slate-800 dark:text-slate-200 mt-0.5 block">{node.port}</span>
            </div>
          </div>

          <DownloadResultView node={node} />
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10">
            <span className="text-slate-400 block text-xs mb-2">Mihomo 节点配置参数</span>
            <pre className="text-xs text-slate-700 dark:text-slate-300 overflow-x-auto p-3 bg-black/5 dark:bg-black/30 rounded-xl leading-relaxed">
              {JSON.stringify(
                {
                  name: node.name,
                  type: node.type,
                  server: node.server,
                  port: node.port,
                  ...(node.protocolConfig || {}),
                },
                null,
                2
              )}
            </pre>
          </div>
        </div>
      )}
    </Modal>
  );
};
