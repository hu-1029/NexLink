import { create } from 'zustand';
import type { ProfileItem } from '../../shared/types';

interface ProfileStore {
  subscriptions: ProfileItem[];
  activeSubscriptionId: string;
  isUpdatingAll: boolean;

  // Actions
  setSubscriptions: (subs: ProfileItem[]) => void;
  setActiveSubscription: (id: string) => void;
  toggleSubscriptionEnabled: (id: string) => Promise<void>;
  updateSubscription: (id: string) => Promise<void>;
  updateAllSubscriptions: () => Promise<void>;
  addSubscription: (sub: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'>) => Promise<string>;
  editSubscription: (payload: {
    id: string;
    name: string;
    url?: string;
    autoUpdateInterval?: number;
  }) => Promise<ProfileItem | null>;
  deleteSubscription: (id: string) => Promise<void>;
}

export const useProfileStore = create<ProfileStore>((set, get) => ({
  subscriptions: [],
  activeSubscriptionId: '',
  isUpdatingAll: false,

  setSubscriptions: (subs) => set({ subscriptions: subs }),

  setActiveSubscription: (id: string) => {
    set((state) => ({
      activeSubscriptionId: id,
      subscriptions: state.subscriptions.map((s) => ({
        ...s,
        active: s.id === id,
      })),
    }));
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveState({ activeSubscriptionId: id }).catch(console.error);
    }
  },

  toggleSubscriptionEnabled: async (id: string) => {
    if (window.nexlinkAPI?.subscriptions) {
      await window.nexlinkAPI.subscriptions.toggle(id);
    } else {
      set((state) => ({
        subscriptions: state.subscriptions.map((s) =>
          s.id === id ? { ...s, enabled: !s.enabled } : s
        ),
      }));
    }
  },

  updateSubscription: async (id) => {
    const revision = get().subscriptions.find(s => s.id === id)?.sourceRevision ?? 0;
    // 旧 IPC 回包可能晚于新地址的数据推送，不能覆盖主进程已同步的状态。
    const markFailure = (message: string) => set(state => ({
      subscriptions: state.subscriptions.map(s =>
        s.id === id && (s.sourceRevision ?? 0) === revision && s.status === 'updating'
          ? { ...s, status: 'error' as const, errorMessage: message } : s
      ),
    }));
    set((state) => ({
      subscriptions: state.subscriptions.map((s) =>
        s.id === id ? { ...s, status: 'updating' as const } : s
      ),
    }));

    try {
      if (window.nexlinkAPI?.subscriptions) {
        const res = await window.nexlinkAPI.subscriptions.update(id);
        if (res && res.success === false) {
          markFailure(res.error || '更新失败');
        }
      } else {
        await new Promise((resolve) => setTimeout(resolve, 600));
        set((state) => ({
          subscriptions: state.subscriptions.map((s) =>
            s.id === id ? { ...s, status: 'ok' as const, updatedAt: '刚刚' } : s
          ),
        }));
      }
    } catch (err: any) {
      markFailure(err?.message || '更新异常');
    }
  },

  updateAllSubscriptions: async () => {
    if (get().isUpdatingAll) return;
    set({ isUpdatingAll: true });
    try {
      if (window.nexlinkAPI?.subscriptions) {
        await window.nexlinkAPI.subscriptions.updateAll();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    } catch (err) {
      console.error('批量更新订阅失败:', err);
    } finally {
      set({ isUpdatingAll: false });
    }
  },

  addSubscription: async (newSub) => {
    if (window.nexlinkAPI?.subscriptions) {
      const created = await window.nexlinkAPI.subscriptions.add(newSub);
      return created.id;
    }

    const id = `sub-${Date.now()}`;
    const item: ProfileItem = {
      ...newSub,
      id,
      nodeCount: 0,
      updatedAt: '从未更新',
      status: 'ok',
      enabled: true,
      active: false,
    };
    set((state) => ({
      subscriptions: [item, ...state.subscriptions],
    }));
    return id;
  },

  editSubscription: async (payload) => {
    if (window.nexlinkAPI?.subscriptions?.edit) {
      return await window.nexlinkAPI.subscriptions.edit(payload);
    }

    let updatedItem: ProfileItem | null = null;
    set((state) => ({
      subscriptions: state.subscriptions.map((s) => {
        if (s.id !== payload.id) return s;
        updatedItem = {
          ...s,
          name: payload.name,
          ...(s.type === 'remote' && payload.url !== undefined ? { url: payload.url } : {}),
          ...(s.type === 'remote' && payload.autoUpdateInterval !== undefined
            ? { autoUpdateInterval: payload.autoUpdateInterval }
            : {}),
        };
        return updatedItem;
      }),
    }));
    return updatedItem;
  },

  deleteSubscription: async (id) => {
    if (window.nexlinkAPI?.subscriptions) {
      await window.nexlinkAPI.subscriptions.delete(id);
    } else {
      set((state) => ({
        subscriptions: state.subscriptions.filter((s) => s.id !== id),
      }));
    }
  },
}));
