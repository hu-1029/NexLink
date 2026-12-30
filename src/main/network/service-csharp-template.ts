/**
 * Windows SYSTEM 守护服务 C# 源码模板构建器
 * 严格遵循纯 ASCII 与 C# 5.0 语法，兼容 Windows 10/11 内置 csc.exe
 */
import { uwpLoopbackSource } from './uwp-loopback';

export interface ServiceCSharpTemplateParams {
  port: number;
  serviceName: string;
  serviceVersion: string;
  trustedMihomoHashes: string[];
}

export function buildServiceCSharpSource(params: ServiceCSharpTemplateParams): string {
  const { port, serviceName, serviceVersion, trustedMihomoHashes } = params;
  const allowedMihomoInit = trustedMihomoHashes
    .map((h) => `\n            "${h.trim().toUpperCase()}"`)
    .join(',');
  return `using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace NexLinkServiceHost
{
    public class NexLinkCoreService : ServiceBase
    {
        private HttpListener _listener;
        private Thread _listenThread;
        private volatile bool _stopping = false;
        private readonly object _procLock = new object();
        private readonly object _logLock = new object();
        private readonly object _coreLogLock = new object();
        private Process _coreProcess = null;
        private StreamWriter _coreLogWriter = null;
        private long _coreLogBytesWritten = 0;
        private const long MaxCoreLogBytes = 5 * 1024 * 1024;
        private string _authToken = "";
        private bool _tunWasEnabled = false;
        private readonly string _serviceDir;
        private readonly string _lockedBinDir;
        private readonly string _lockedBinPath;
        private readonly string _lockedRuntimeDir;
        private readonly string _lockedConfigPath;
        private readonly string _lockedBinHashPath;
        private readonly string _lockedManifestPath;
        private readonly string _lockedCoreLogPath;
        private readonly string _serviceLogPath;
        // Official Wintun 0.14.1 SHA-256 allowlist (amd64, arm64, x86, arm)
        private static readonly HashSet<string> AllowedWintunSha256 = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE",
            "F7BA89005544BE9D85231A9E0D5F23B2D15B3311667E2DAD0DEBD344918A3F80",
            "D694FA46AB4CFEBCB2632D094C7AA97278EEF2F8052438621766D863AE98A931",
            "DAAD267411ECDC70A0535E274D2C3E9DA3D0084BDAC7662CB8424DD4A031B4D9"
        };
        private static readonly HashSet<string> AllowedMihomoSha256 = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {${allowedMihomoInit}
        };
        private static readonly HashSet<string> TrustedWriteSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
        };

        public NexLinkCoreService()
        {
            ServiceName = "${serviceName}";
            CanStop = true;
            CanShutdown = true;
            AutoLog = true;
            _serviceDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\\\', '/');
            _lockedBinDir = Path.Combine(_serviceDir, "bin");
            _lockedBinPath = Path.Combine(_lockedBinDir, "mihomo.exe");
            _lockedRuntimeDir = Path.Combine(_serviceDir, "runtime");
            _lockedConfigPath = Path.Combine(_lockedRuntimeDir, "config.yaml");
            _lockedBinHashPath = Path.Combine(_serviceDir, "mihomo.sha256");
            _lockedManifestPath = Path.Combine(_serviceDir, "mihomo-manifest.json");
            _lockedCoreLogPath = Path.Combine(_serviceDir, "mihomo-service.log");
            _serviceLogPath = Path.Combine(_serviceDir, "service.log");
        }

        private void Log(string msg)
        {
            lock (_logLock)
            {
                try
                {
                    if (File.Exists(_serviceLogPath) && new FileInfo(_serviceLogPath).Length > 2 * 1024 * 1024)
                    {
                        File.WriteAllText(_serviceLogPath, "", Encoding.UTF8);
                    }
                    File.AppendAllText(
                        _serviceLogPath,
                        "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + Environment.NewLine,
                        Encoding.UTF8
                    );
                }
                catch { }
            }
        }

        private static string ComputeFileSha256(string filePath)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                byte[] hash = sha.ComputeHash(fs);
                return BitConverter.ToString(hash).Replace("-", "").ToUpperInvariant();
            }
        }

        private static void VerifyNotReparsePointChain(string targetPath)
        {
            string current = Path.GetFullPath(targetPath).TrimEnd('\\\\', '/');
            string root = Path.GetPathRoot(current);
            while (!string.IsNullOrEmpty(current) && !string.Equals(current, root, StringComparison.OrdinalIgnoreCase))
            {
                if (Directory.Exists(current) || File.Exists(current))
                {
                    FileAttributes attrs = File.GetAttributes(current);
                    if ((attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new UnauthorizedAccessException("Reparse point (junction/symlink) rejected in path chain: " + current);
                    }
                }
                string parent = Path.GetDirectoryName(current);
                if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase)) break;
                current = parent;
            }
        }

        private static void VerifyDirectoryAclLocked(string dirPath)
        {
            if (!Directory.Exists(dirPath))
            {
                throw new InvalidOperationException("Required locked directory missing: " + dirPath);
            }
            VerifyNotReparsePointChain(dirPath);
            DirectorySecurity ds = Directory.GetAccessControl(dirPath);
            IdentityReference ownerRef = ds.GetOwner(typeof(SecurityIdentifier));
            string ownerSid = ownerRef != null ? ownerRef.Value : "";
            if (!TrustedWriteSids.Contains(ownerSid))
            {
                throw new UnauthorizedAccessException("Directory owner unsafe (untrusted owner SID " + ownerSid + "): " + dirPath);
            }
            AuthorizationRuleCollection rules = ds.GetAccessRules(true, true, typeof(SecurityIdentifier));
            FileSystemRights dangerousRights =
                FileSystemRights.WriteData |
                FileSystemRights.AppendData |
                FileSystemRights.CreateFiles |
                FileSystemRights.CreateDirectories |
                FileSystemRights.WriteAttributes |
                FileSystemRights.WriteExtendedAttributes |
                FileSystemRights.Delete |
                FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions |
                FileSystemRights.TakeOwnership;
            foreach (FileSystemAccessRule rule in rules)
            {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                string sid = rule.IdentityReference != null ? rule.IdentityReference.Value : "";
                if (TrustedWriteSids.Contains(sid)) continue;
                if ((rule.FileSystemRights & dangerousRights) != 0)
                {
                    throw new UnauthorizedAccessException("Directory ACL unsafe (writable by non-admin SID " + sid + "): " + dirPath);
                }
            }
        }

        private static void VerifyFileAclLocked(string filePath)
        {
            if (!File.Exists(filePath))
            {
                throw new FileNotFoundException("Required locked file missing: " + filePath);
            }
            VerifyNotReparsePointChain(filePath);
            FileSecurity fs = File.GetAccessControl(filePath);
            IdentityReference ownerRef = fs.GetOwner(typeof(SecurityIdentifier));
            string ownerSid = ownerRef != null ? ownerRef.Value : "";
            if (!TrustedWriteSids.Contains(ownerSid))
            {
                throw new UnauthorizedAccessException("File owner unsafe (untrusted owner SID " + ownerSid + "): " + filePath);
            }
            AuthorizationRuleCollection rules = fs.GetAccessRules(true, true, typeof(SecurityIdentifier));
            FileSystemRights dangerousRights =
                FileSystemRights.WriteData |
                FileSystemRights.AppendData |
                FileSystemRights.CreateFiles |
                FileSystemRights.CreateDirectories |
                FileSystemRights.WriteAttributes |
                FileSystemRights.WriteExtendedAttributes |
                FileSystemRights.Delete |
                FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions |
                FileSystemRights.TakeOwnership;
            foreach (FileSystemAccessRule rule in rules)
            {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                string sid = rule.IdentityReference != null ? rule.IdentityReference.Value : "";
                if (TrustedWriteSids.Contains(sid)) continue;
                if ((rule.FileSystemRights & dangerousRights) != 0)
                {
                    throw new UnauthorizedAccessException("File ACL unsafe (writable by non-admin SID " + sid + "): " + filePath);
                }
            }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_FILE_INFO
        {
            public uint cbStruct;
            public string pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_DATA
        {
            public uint cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public uint dwUIChoice;
            public uint fdwRevocationChecks;
            public uint dwUnionChoice;
            public IntPtr pFile;
            public uint dwStateAction;
            public IntPtr hWVTStateData;
            public string pwszURLReference;
            public uint dwProvFlags;
            public uint dwUIContext;
        }

        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
        private static extern uint WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, ref WINTRUST_DATA pWVTData);

        private static bool VerifyAuthenticodeSignature(string filePath)
        {
            IntPtr fileInfoPtr = IntPtr.Zero;
            try
            {
                var fileInfo = new WINTRUST_FILE_INFO
                {
                    cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)),
                    pcwszFilePath = filePath,
                    hFile = IntPtr.Zero,
                    pgKnownSubject = IntPtr.Zero
                };
                fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
                Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);

                var wvt = new WINTRUST_DATA
                {
                    cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA)),
                    dwUIChoice = 2, // WTD_UI_NONE
                    fdwRevocationChecks = 0, // WTD_REVOKE_NONE
                    dwUnionChoice = 1, // WTD_CHOICE_FILE
                    pFile = fileInfoPtr,
                    dwStateAction = 1, // WTD_STATEACTION_VERIFY
                    dwProvFlags = 0x00000010 // WTD_SAFER_FLAG
                };
                Guid action = new Guid("{00AAC56B-CD44-11d0-8CC2-00C04FC295EE}");
                uint status = WinVerifyTrust(IntPtr.Zero, action, ref wvt);
                wvt.dwStateAction = 2; // WTD_STATEACTION_CLOSE
                WinVerifyTrust(IntPtr.Zero, action, ref wvt);
                return status == 0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (fileInfoPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(fileInfoPtr);
            }
        }

        private void VerifyTrustedMihomoSource(string binPath, string actualBinHash)
        {
            if (AllowedMihomoSha256.Contains(actualBinHash))
            {
                return;
            }
            if (File.Exists(_lockedManifestPath))
            {
                VerifyFileAclLocked(_lockedManifestPath);
                string rawManifest = File.ReadAllText(_lockedManifestPath, Encoding.UTF8);
                var ser = new JavaScriptSerializer();
                var root = ser.Deserialize<Dictionary<string, object>>(rawManifest);
                if (root != null && root.ContainsKey("entries") && root["entries"] is System.Collections.ArrayList)
                {
                    var entries = (System.Collections.ArrayList)root["entries"];
                    foreach (object itemObj in entries)
                    {
                        var entry = itemObj as Dictionary<string, object>;
                        if (entry != null && entry.ContainsKey("sha256"))
                        {
                            string entryHash = Convert.ToString(entry["sha256"]).Trim().ToUpperInvariant();
                            if (string.Equals(entryHash, actualBinHash, StringComparison.OrdinalIgnoreCase))
                            {
                                return;
                            }
                        }
                    }
                }
            }
            if (VerifyAuthenticodeSignature(binPath))
            {
                return;
            }
            throw new UnauthorizedAccessException("Untrusted mihomo.exe source rejected by SYSTEM service (not in verified manifest and no valid Authenticode signature)");
        }

        private static void VerifyDirectoryDlls(string dirPath, bool requireWintun)
        {
            string[] dlls = Directory.GetFiles(dirPath, "*.dll", SearchOption.TopDirectoryOnly);
            bool foundValidWintun = false;
            foreach (string dll in dlls)
            {
                string name = Path.GetFileName(dll).ToLowerInvariant();
                if (name != "wintun.dll")
                {
                    throw new UnauthorizedAccessException("Unexpected DLL found in locked directory: " + dll);
                }
                string actualHash = ComputeFileSha256(dll);
                if (!AllowedWintunSha256.Contains(actualHash))
                {
                    throw new UnauthorizedAccessException("wintun.dll SHA-256 verification failed: " + actualHash);
                }
                foundValidWintun = true;
            }
            if (requireWintun && !foundValidWintun)
            {
                throw new FileNotFoundException("Verified wintun.dll is required in locked runtime directory: " + dirPath);
            }
        }

        protected override void OnStart(string[] args)
        {
            _stopping = false;
            LoadToken();
            _listener = new HttpListener();
            _listener.Prefixes.Add("http://127.0.0.1:${port}/");
            _listener.Start();
            _listenThread = new Thread(ListenLoop);
            _listenThread.IsBackground = true;
            _listenThread.Start();
            Log("NexLinkCoreService started on 127.0.0.1:${port}");
        }

        protected override void OnStop()
        {
            ShutdownInternal();
        }

        protected override void OnShutdown()
        {
            ShutdownInternal();
        }

        private void ShutdownInternal()
        {
            _stopping = true;
            try { StopCoreProcess(); } catch { }
            try { if (_listener != null && _listener.IsListening) _listener.Stop(); } catch { }
            try { if (_listener != null) _listener.Close(); } catch { }
            Log("NexLinkCoreService stopped.");
        }

        private void LoadToken()
        {
            string tokenPath = Path.Combine(_serviceDir, "service.token");
            if (!File.Exists(tokenPath)) return;
            VerifyFileAclLocked(tokenPath);
            string tok = File.ReadAllText(tokenPath, Encoding.UTF8).Trim().TrimStart('\\uFEFF');
            if (!System.Text.RegularExpressions.Regex.IsMatch(tok, "^[a-fA-F0-9]{64}$"))
            {
                throw new InvalidDataException("Invalid service.token format");
            }
            _authToken = tok;
        }

        private void ListenLoop()
        {
            while (!_stopping && _listener != null && _listener.IsListening)
            {
                try
                {
                    HttpListenerContext ctx = _listener.GetContext();
                    ThreadPool.QueueUserWorkItem(delegate { HandleRequest(ctx); });
                }
                catch (HttpListenerException)
                {
                    if (_stopping) break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Log("ListenLoop error: " + ex.Message);
                }
            }
        }

        private void WriteJson(HttpListenerResponse res, int statusCode, object payload)
        {
            try
            {
                res.StatusCode = statusCode;
                res.ContentType = "application/json; charset=utf-8";
                byte[] buf = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(payload));
                res.ContentLength64 = buf.Length;
                res.OutputStream.Write(buf, 0, buf.Length);
                res.OutputStream.Close();
            }
            catch { }
        }

        private static bool ConstantTimeEquals(string a, string b)
        {
            if (a == null || b == null) return false;
            byte[] ba = Encoding.UTF8.GetBytes(a);
            byte[] bb = Encoding.UTF8.GetBytes(b);
            int diff = ba.Length ^ bb.Length;
            int maxLen = Math.Max(ba.Length, bb.Length);
            for (int i = 0; i < maxLen; i++)
            {
                byte x = i < ba.Length ? ba[i] : (byte)0;
                byte y = i < bb.Length ? bb[i] : (byte)0;
                diff |= (x ^ y);
            }
            return diff == 0;
        }

        private static void ValidateConfigContentSafety(string configContent)
        {
            if (Regex.IsMatch(configContent, @"^\\s*external-controller-(tls|unix|pipe)\\s*:", RegexOptions.IgnoreCase | RegexOptions.Multiline))
            {
                throw new UnauthorizedAccessException("Unsupported external-controller transport rejected by service");
            }
            MatchCollection matches = Regex.Matches(configContent, @"^\\s*external-controller\\s*:\\s*(.+)$", RegexOptions.IgnoreCase | RegexOptions.Multiline);
            foreach (Match m in matches)
            {
                string rawVal = m.Groups[1].Value;
                rawVal = Regex.Replace(rawVal, @"\\s+#.*$", "").Trim();
                if ((rawVal.StartsWith("'") && rawVal.EndsWith("'")) || (rawVal.StartsWith("\\"") && rawVal.EndsWith("\\"")))
                {
                    if (rawVal.Length >= 2) rawVal = rawVal.Substring(1, rawVal.Length - 2).Trim();
                }
                if (string.IsNullOrEmpty(rawVal)) continue;
                Match hostPort = Regex.Match(rawVal, @"^(127\\.0\\.0\\.1|localhost|\\[::1\\]):([1-9]\\d{0,4})$", RegexOptions.IgnoreCase);
                if (!hostPort.Success)
                {
                    throw new UnauthorizedAccessException("external-controller must bind strictly to loopback (127.0.0.1): " + rawVal);
                }
                int ctlPort;
                if (!int.TryParse(hostPort.Groups[2].Value, out ctlPort) || ctlPort < 1 || ctlPort > 65535)
                {
                    throw new UnauthorizedAccessException("Invalid external-controller port: " + rawVal);
                }
            }
        }

        private static bool IsTunEnabledInYaml(string configContent)
        {
            if (string.IsNullOrEmpty(configContent)) return false;
            bool inTunSection = false;
            using (var sr = new StringReader(configContent))
            {
                string rawLine;
                while ((rawLine = sr.ReadLine()) != null)
                {
                    string trimmed = rawLine.Trim();
                    if (string.IsNullOrEmpty(trimmed) || trimmed.StartsWith("#")) continue;
                    bool isTopLevel = rawLine.Length > 0 && !char.IsWhiteSpace(rawLine[0]) && !trimmed.StartsWith("-");
                    if (isTopLevel)
                    {
                        if (Regex.IsMatch(trimmed, @"^tun\\s*:\\s*(#.*)?$", RegexOptions.IgnoreCase))
                        {
                            inTunSection = true;
                            continue;
                        }
                        if (Regex.IsMatch(trimmed, @"^tun\\s*:\\s*\\{.*\\}", RegexOptions.IgnoreCase))
                        {
                            if (Regex.IsMatch(trimmed, @"\\benable\\s*:\\s*true\\b", RegexOptions.IgnoreCase)) return true;
                            inTunSection = false;
                            continue;
                        }
                        inTunSection = false;
                        continue;
                    }
                    if (inTunSection)
                    {
                        string noComment = Regex.Replace(trimmed, @"\\s+#.*$", "").Trim();
                        if (Regex.IsMatch(noComment, @"^enable\\s*:\\s*true$", RegexOptions.IgnoreCase)) return true;
                        if (Regex.IsMatch(noComment, @"^enable\\s*:\\s*false$", RegexOptions.IgnoreCase)) return false;
                    }
                }
            }
            return false;
        }

        private void RotateCoreLogLockedIfNeeded(long incomingBytes)
        {
            if (string.IsNullOrEmpty(_lockedCoreLogPath)) return;
            if (_coreLogBytesWritten + incomingBytes < MaxCoreLogBytes) return;
            if (_coreLogWriter != null)
            {
                try { _coreLogWriter.Flush(); _coreLogWriter.Close(); _coreLogWriter.Dispose(); } catch { }
                _coreLogWriter = null;
            }
            string backupLog = _lockedCoreLogPath + ".1";
            try
            {
                if (File.Exists(backupLog)) File.Delete(backupLog);
                if (File.Exists(_lockedCoreLogPath)) File.Move(_lockedCoreLogPath, backupLog);
            }
            catch
            {
                try { File.WriteAllText(_lockedCoreLogPath, "", Encoding.UTF8); } catch { }
            }
            _coreLogBytesWritten = 0;
            try
            {
                _coreLogWriter = new StreamWriter(
                    new FileStream(_lockedCoreLogPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite),
                    Encoding.UTF8
                )
                {
                    AutoFlush = true
                };
            }
            catch { _coreLogWriter = null; }
        }

        private void WriteCoreLogLine(string line)
        {
            if (line == null) return;
            lock (_coreLogLock)
            {
                if (_coreLogWriter == null) return;
                try
                {
                    long bytes = Encoding.UTF8.GetByteCount(line) + 2;
                    RotateCoreLogLockedIfNeeded(bytes);
                    if (_coreLogWriter != null)
                    {
                        _coreLogWriter.WriteLine(line);
                        _coreLogBytesWritten += bytes;
                    }
                }
                catch { }
            }
        }

        private bool TryReadJsonBody(HttpListenerRequest req, HttpListenerResponse res, out Dictionary<string, object> data)
        {
            data = null;
            const int MaxBodyBytes = 5 * 1024 * 1024;
            if (req.ContentLength64 > MaxBodyBytes)
            {
                WriteJson(res, 413, new { ok = false, error = "Request body exceeds 5MB limit" });
                return false;
            }
            byte[] bodyBytes;
            using (var ms = new MemoryStream())
            {
                byte[] chunk = new byte[8192];
                int totalRead = 0;
                int n;
                while ((n = req.InputStream.Read(chunk, 0, chunk.Length)) > 0)
                {
                    totalRead += n;
                    if (totalRead > MaxBodyBytes)
                    {
                        WriteJson(res, 413, new { ok = false, error = "Request body exceeds 5MB limit" });
                        return false;
                    }
                    ms.Write(chunk, 0, n);
                }
                bodyBytes = ms.ToArray();
            }
            string body = Encoding.UTF8.GetString(bodyBytes);
            var serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = MaxBodyBytes + 65536;
            data = serializer.Deserialize<Dictionary<string, object>>(body);
            return true;
        }

        private void VerifyLockedDirectoriesAcl()
        {
            string appParentDir = Path.GetDirectoryName(_serviceDir);
            if (!string.IsNullOrEmpty(appParentDir)) VerifyDirectoryAclLocked(appParentDir);
            VerifyDirectoryAclLocked(_serviceDir);
            VerifyDirectoryAclLocked(_lockedBinDir);
            VerifyDirectoryAclLocked(_lockedRuntimeDir);
        }

        private void WriteLockedConfigAtomically(string configContent)
        {
            string tmpCfg = _lockedConfigPath + ".tmp";
            File.WriteAllText(tmpCfg, configContent, new UTF8Encoding(false));
            if (File.Exists(_lockedConfigPath)) File.Delete(_lockedConfigPath);
            File.Move(tmpCfg, _lockedConfigPath);
        }

        private void HandleRequest(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse res = ctx.Response;

            try
            {
                string token = req.Headers["X-NexLink-Token"] ?? "";
                if (string.IsNullOrEmpty(_authToken) || !ConstantTimeEquals(token, _authToken))
                {
                    WriteJson(res, 403, new { ok = false, error = "Forbidden: invalid service token" });
                    return;
                }

                string path = (req.Url != null ? req.Url.AbsolutePath : "/").TrimEnd('/').ToLowerInvariant();
                if (string.IsNullOrEmpty(path)) path = "/";

                if (req.HttpMethod == "GET" && path == "/ping")
                {
                    bool running = false;
                    int pid = 0;
                    lock (_procLock)
                    {
                        if (_coreProcess != null && !_coreProcess.HasExited)
                        {
                            running = true;
                            pid = _coreProcess.Id;
                        }
                    }
                    WriteJson(res, 200, new { ok = true, version = "${serviceVersion}", uwpLoopback = true, coreRunning = running, corePid = pid });
                    return;
                }

                if (req.HttpMethod == "POST" && path == "/uwp-loopback")
                {
                    if (req.ContentLength64 < 0 || req.ContentLength64 > 512 * 1024)
                    {
                        WriteJson(res, 413, new { ok = false, error = "Invalid loopback request size" });
                        return;
                    }
                    Dictionary<string, object> data;
                    if (!TryReadJsonBody(req, res, out data)) return;
                    if (!UwpLoopback.TryApply(data))
                    {
                        WriteJson(res, 400, new { ok = false, error = "Invalid loopback action or SID list" });
                        return;
                    }
                    WriteJson(res, 200, new { ok = true });
                    return;
                }

                if (req.HttpMethod == "POST" && path == "/start")
                {
                    Dictionary<string, object> data;
                    if (!TryReadJsonBody(req, res, out data))
                    {
                        return;
                    }
                    string configContent = data != null && data.ContainsKey("configContent") ? data["configContent"] as string : "";
                    int apiPort = data != null && data.ContainsKey("apiPort") ? Convert.ToInt32(data["apiPort"]) : 9097;

                    // Security boundary: ignore caller binPath/configDir/configPath/logPath completely;
                    // SYSTEM only executes pinned _lockedBinPath with pinned _lockedRuntimeDir.
                    if (string.IsNullOrEmpty(configContent) || configContent.Length > 5 * 1024 * 1024)
                    {
                        WriteJson(res, 400, new { ok = false, error = "Missing or oversized configContent" });
                        return;
                    }
                    if (apiPort < 1024 || apiPort > 65535)
                    {
                        WriteJson(res, 400, new { ok = false, error = "Invalid apiPort" });
                        return;
                    }

                    int pid = StartCoreProcess(configContent, apiPort);
                    WriteJson(res, 200, new { ok = true, pid = pid });
                    return;
                }

                if (req.HttpMethod == "POST" && path == "/reload")
                {
                    Dictionary<string, object> data;
                    if (!TryReadJsonBody(req, res, out data))
                    {
                        return;
                    }
                    string configContent = data != null && data.ContainsKey("configContent") ? data["configContent"] as string : "";
                    if (string.IsNullOrEmpty(configContent) || configContent.Length > 5 * 1024 * 1024)
                    {
                        WriteJson(res, 400, new { ok = false, error = "Missing or oversized configContent" });
                        return;
                    }

                    int statusCode;
                    string reloadError;
                    string lockedConfigPath;
                    if (!TryReloadCoreConfig(configContent, out statusCode, out reloadError, out lockedConfigPath))
                    {
                        WriteJson(res, statusCode, new { ok = false, error = reloadError });
                        return;
                    }

                    WriteJson(res, 200, new { ok = true, lockedConfigPath = lockedConfigPath });
                    return;
                }

                if (req.HttpMethod == "POST" && path == "/stop")
                {
                    StopCoreProcess();
                    WriteJson(res, 200, new { ok = true });
                    return;
                }

                if (req.HttpMethod == "POST" && path == "/cleanup-routes")
                {
                    CleanupTunRoutes();
                    WriteJson(res, 200, new { ok = true });
                    return;
                }

                WriteJson(res, 404, new { ok = false, error = "Not Found" });
            }
            catch (Exception ex)
            {
                Log("HandleRequest error: " + ex.Message);
                WriteJson(res, 500, new { ok = false, error = ex.Message });
            }
        }

        private bool TryReloadCoreConfig(string configContent, out int statusCode, out string error, out string lockedConfigPath)
        {
            lock (_procLock)
            {
                if (_coreProcess == null || _coreProcess.HasExited)
                {
                    statusCode = 409;
                    error = "Mihomo core process is not running";
                    lockedConfigPath = null;
                    return false;
                }

                // 1. Verify parent app dir + serviceDir + bin + runtime ACL and full parent reparse-point chain
                VerifyLockedDirectoriesAcl();

                // 2. Validate configContent loopback controller & verify DLLs before overwriting locked config
                ValidateConfigContentSafety(configContent);
                bool configUsesTun = IsTunEnabledInYaml(configContent);
                VerifyDirectoryDlls(_lockedBinDir, false);
                VerifyDirectoryDlls(_lockedRuntimeDir, configUsesTun);

                // 3. Atomically write config.yaml inside locked runtime dir
                WriteLockedConfigAtomically(configContent);

                // 4. Preserve TUN cleanup flag if TUN was enabled either previously or in the new config
                _tunWasEnabled = _tunWasEnabled || configUsesTun;
                Log("Reloaded locked config.yaml (configUsesTun=" + configUsesTun + ", tunWasEnabled=" + _tunWasEnabled + ")");

                statusCode = 200;
                error = null;
                lockedConfigPath = _lockedConfigPath;
                return true;
            }
        }

        private int StartCoreProcess(string configContent, int apiPort)
        {
            lock (_procLock)
            {
                StopCoreProcessLocked();

                // 1. Verify parent app dir + serviceDir + bin + runtime ACL and full parent reparse-point chain
                VerifyLockedDirectoriesAcl();

                VerifyFileAclLocked(_lockedBinPath);
                VerifyFileAclLocked(_lockedBinHashPath);
                string expectedBinHash = File.ReadAllText(_lockedBinHashPath, Encoding.UTF8).Trim().ToUpperInvariant();
                string actualBinHash = ComputeFileSha256(_lockedBinPath);
                if (string.IsNullOrEmpty(expectedBinHash) || !string.Equals(expectedBinHash, actualBinHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new UnauthorizedAccessException("Pinned mihomo.exe SHA-256 verification failed");
                }
                VerifyTrustedMihomoSource(_lockedBinPath, actualBinHash);

                // 2. Validate configContent loopback controller & write atomically into locked runtime dir (never trust user-writable configDir)
                ValidateConfigContentSafety(configContent);
                WriteLockedConfigAtomically(configContent);

                bool configUsesTun = IsTunEnabledInYaml(configContent);

                // 3. Verify no untrusted DLLs exist in locked bin/runtime dirs and verify wintun.dll SHA-256
                VerifyDirectoryDlls(_lockedBinDir, false);
                VerifyDirectoryDlls(_lockedRuntimeDir, configUsesTun);

                _tunWasEnabled = configUsesTun;
                // API secret is embedded inside config.yaml; omit -secret from process command line
                string args = string.Format(
                    "-d \\"{0}\\" -f \\"{1}\\" -ext-ctl 127.0.0.1:{2}",
                    _lockedRuntimeDir, _lockedConfigPath, apiPort
                );

                var psi = new ProcessStartInfo
                {
                    FileName = _lockedBinPath,
                    Arguments = args,
                    WorkingDirectory = _lockedRuntimeDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                // Sanitize PATH so SYSTEM cannot resolve DLLs from any user-writable directory
                psi.EnvironmentVariables["PATH"] = Environment.SystemDirectory + ";" + Environment.GetFolderPath(Environment.SpecialFolder.Windows);

                if (!string.IsNullOrEmpty(_lockedCoreLogPath))
                {
                    lock (_coreLogLock)
                    {
                        try
                        {
                            if (File.Exists(_lockedCoreLogPath))
                            {
                                long existingLen = new FileInfo(_lockedCoreLogPath).Length;
                                if (existingLen >= MaxCoreLogBytes)
                                {
                                    string backupLog = _lockedCoreLogPath + ".1";
                                    if (File.Exists(backupLog)) File.Delete(backupLog);
                                    File.Move(_lockedCoreLogPath, backupLog);
                                    _coreLogBytesWritten = 0;
                                }
                                else
                                {
                                    _coreLogBytesWritten = existingLen;
                                }
                            }
                            else
                            {
                                _coreLogBytesWritten = 0;
                            }
                            _coreLogWriter = new StreamWriter(
                                new FileStream(_lockedCoreLogPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite),
                                Encoding.UTF8
                            )
                            {
                                AutoFlush = true
                            };
                        }
                        catch { _coreLogWriter = null; }
                    }
                    WriteCoreLogLine(Environment.NewLine + "--- NexLink Service Mihomo Core Starting at " + DateTime.UtcNow.ToString("o") + " ---");
                }

                var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        WriteCoreLogLine(e.Data);
                    }
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        WriteCoreLogLine(e.Data);
                    }
                };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _coreProcess = proc;
                Log("Started mihomo.exe PID=" + proc.Id + " apiPort=" + apiPort);
                return proc.Id;
            }
        }

        private void StopCoreProcess()
        {
            lock (_procLock)
            {
                StopCoreProcessLocked();
            }
        }

        private void StopCoreProcessLocked()
        {
            if (_coreProcess != null)
            {
                try
                {
                    if (!_coreProcess.HasExited)
                    {
                        _coreProcess.Kill();
                        _coreProcess.WaitForExit(3000);
                    }
                }
                catch { }
                try { _coreProcess.Dispose(); } catch { }
                _coreProcess = null;
            }

            lock (_coreLogLock)
            {
                if (_coreLogWriter != null)
                {
                    try { _coreLogWriter.Flush(); _coreLogWriter.Close(); _coreLogWriter.Dispose(); } catch { }
                    _coreLogWriter = null;
                }
            }

            if (_tunWasEnabled)
            {
                CleanupTunRoutes();
                _tunWasEnabled = false;
            }
        }

        private void CleanupTunRoutes()
        {
            try
            {
                var psi1 = new ProcessStartInfo
                {
                    FileName = "route.exe",
                    Arguments = "delete 0.0.0.0 198.18.0.2",
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi1))
                {
                    if (p != null) p.WaitForExit(1500);
                }
            }
            catch { }

            try
            {
                var psi2 = new ProcessStartInfo
                {
                    FileName = "route.exe",
                    Arguments = "delete 198.18.0.0",
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi2))
                {
                    if (p != null) p.WaitForExit(1500);
                }
            }
            catch { }

            try
            {
                var psiDns = new ProcessStartInfo
                {
                    FileName = "ipconfig.exe",
                    Arguments = "/flushdns",
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psiDns))
                {
                    if (p != null) p.WaitForExit(2000);
                }
            }
            catch { }
        }

        public static void Main()
        {
            ServiceBase.Run(new NexLinkCoreService());
        }
    }
${uwpLoopbackSource}
}
`;
}
