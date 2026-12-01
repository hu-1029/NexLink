import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { Modal } from './Modal';
import { Button } from './Button';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface ActiveConfirmRequest extends ConfirmDialogOptions {
  resolve: (confirmed: boolean) => void;
}

type ConfirmListener = (req: ActiveConfirmRequest | null) => void;

let activeListener: ConfirmListener | null = null;
let pendingRequest: ActiveConfirmRequest | null = null;

/**
 * 全局触发统一确认弹窗（同一时间仅允许展示一个，重复触发返回 false）
 */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  if (!activeListener || pendingRequest) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const req: ActiveConfirmRequest = {
      ...options,
      resolve: (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        if (pendingRequest === req) {
          pendingRequest = null;
        }
        resolve(confirmed);
      },
    };
    pendingRequest = req;
    activeListener?.(req);
  });
}

export const ConfirmDialogContainer: React.FC = () => {
  const [request, setRequest] = useState<ActiveConfirmRequest | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeListener = setRequest;
    return () => {
      activeListener = null;
      if (pendingRequest) {
        pendingRequest.resolve(false);
        pendingRequest = null;
      }
    };
  }, []);

  useEffect(() => {
    if (request) {
      cancelButtonRef.current?.focus();
    }
  }, [request]);

  const handleClose = useCallback(() => {
    setRequest((curr) => {
      curr?.resolve(false);
      return null;
    });
  }, []);

  const handleConfirm = useCallback(() => {
    setRequest((curr) => {
      curr?.resolve(true);
      return null;
    });
  }, []);

  const isDanger = Boolean(request?.danger);
  const confirmLabel = request?.confirmText || (isDanger ? '确认删除' : '确认');
  const cancelLabel = request?.cancelText || '取消';

  return (
    <Modal
      isOpen={Boolean(request)}
      onClose={handleClose}
      title={request?.title || '操作确认'}
      maxWidth="sm"
      closeOnBackdropClick={true}
      zIndexClassName="z-[60]"
      footer={
        <div className="flex items-center justify-end gap-2 w-full">
          <Button
            ref={cancelButtonRef}
            type="button"
            variant="secondary"
            size="sm"
            autoFocus
            onClick={handleClose}
            className="text-xs px-3.5 py-1.5"
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={isDanger ? 'danger' : 'primary'}
            size="sm"
            onClick={handleConfirm}
            className={
              isDanger
                ? 'text-xs px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 active:bg-rose-800 text-white dark:bg-rose-600 dark:hover:bg-rose-500 dark:text-white border border-rose-500/30 dark:border-rose-500/30 shadow-sm shadow-rose-500/25 font-bold'
                : 'text-xs px-3.5 py-1.5 font-bold'
            }
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {request && (
        <div className="flex items-start gap-3 py-1">
          <div
            className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
              isDanger
                ? 'bg-rose-500/10 text-rose-500'
                : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
            }`}
          >
            {isDanger ? <AlertTriangle className="w-5 h-5" /> : <HelpCircle className="w-5 h-5" />}
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-wrap pt-0.5">
            {request.message}
          </p>
        </div>
      )}
    </Modal>
  );
};
