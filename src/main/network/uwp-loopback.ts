export type LoopbackAction = 'add-only' | 'clear-and-add' | 'clear-only';

export const UWP_SID_PATTERN = /^S-1-15-2(?:-(?:0|[1-9][0-9]{0,9})){7}$/;

export function isUwpSid(value: unknown): value is string {
  return typeof value === 'string' && UWP_SID_PATTERN.test(value) &&
    value.split('-').slice(4).every(part => Number(part) <= 0xffffffff);
}

// 嵌入服务的 C# 5 源码。只接受固定操作和 AppContainer SID，不启动外部进程。
export const uwpLoopbackSource = String.raw`
    internal static class UwpLoopback
    {
        private static readonly object Gate = new object();

        [StructLayout(LayoutKind.Sequential)]
        private struct SidEntry
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [DllImport("FirewallAPI.dll", ExactSpelling = true)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern uint NetworkIsolationGetAppContainerConfig(out uint count, out IntPtr entries);

        [DllImport("FirewallAPI.dll", ExactSpelling = true)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern uint NetworkIsolationSetAppContainerConfig(uint count, [In] SidEntry[] entries);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetProcessHeap();

        [DllImport("kernel32.dll")]
        private static extern bool HeapFree(IntPtr heap, uint flags, IntPtr block);

        private static Dictionary<SecurityIdentifier, uint> ReadCurrent()
        {
            var result = new Dictionary<SecurityIdentifier, uint>();
            uint count;
            IntPtr entries;
            uint err = NetworkIsolationGetAppContainerConfig(out count, out entries);
            if (err != 0) throw new System.ComponentModel.Win32Exception((int)err);
            int stride = Marshal.SizeOf(typeof(SidEntry));
            try
            {
                for (int i = 0; i < count; i++)
                {
                    var entry = (SidEntry)Marshal.PtrToStructure(IntPtr.Add(entries, i * stride), typeof(SidEntry));
                    result[new SecurityIdentifier(entry.Sid)] = entry.Attributes;
                }
                return result;
            }
            finally
            {
                IntPtr heap = GetProcessHeap();
                for (int i = 0; i < count; i++)
                    HeapFree(heap, 0, Marshal.ReadIntPtr(entries, i * stride));
                if (entries != IntPtr.Zero) HeapFree(heap, 0, entries);
            }
        }

        private static void WriteConfig(Dictionary<SecurityIdentifier, uint> config)
        {
            var entries = new SidEntry[config.Count];
            int i = 0;
            try
            {
                foreach (var pair in config)
                {
                    byte[] bytes = new byte[pair.Key.BinaryLength];
                    pair.Key.GetBinaryForm(bytes, 0);
                    entries[i].Sid = Marshal.AllocHGlobal(bytes.Length);
                    Marshal.Copy(bytes, 0, entries[i].Sid, bytes.Length);
                    entries[i].Attributes = pair.Value;
                    i++;
                }
                uint err = NetworkIsolationSetAppContainerConfig((uint)entries.Length, entries);
                if (err != 0) throw new System.ComponentModel.Win32Exception((int)err);
            }
            finally
            {
                foreach (var entry in entries)
                    if (entry.Sid != IntPtr.Zero) Marshal.FreeHGlobal(entry.Sid);
            }
        }

        internal static bool TryApply(Dictionary<string, object> data)
        {
            object op, values;
            if (data == null || data.Count != 2 || !data.TryGetValue("action", out op) ||
                !data.TryGetValue("sids", out values)) return false;
            string action = op as string;
            var list = values as System.Collections.IList;
            if (list == null || list.Count > 4096 ||
                (action != "add-only" && action != "clear-and-add" && action != "clear-only") ||
                (action == "clear-only" && list.Count != 0) ||
                (action == "add-only" && list.Count == 0)) return false;

            var requested = new HashSet<SecurityIdentifier>();
            foreach (object value in list)
            {
                string sid = value as string;
                if (sid == null || sid.Length > 85 || !Regex.IsMatch(sid, @"${UWP_SID_PATTERN.source}")) return false;
                try
                {
                    var parsed = new SecurityIdentifier(sid);
                    if (parsed.Value != sid) return false;
                    requested.Add(parsed);
                }
                catch (ArgumentException) { return false; }
            }

            lock (Gate)
            {
                var config = action == "add-only" ? ReadCurrent() : new Dictionary<SecurityIdentifier, uint>();
                int previous = config.Count;
                foreach (var sid in requested)
                    if (!config.ContainsKey(sid)) config.Add(sid, 0);
                if (action != "add-only" || config.Count != previous) WriteConfig(config);
            }
            return true;
        }
    }
`;
