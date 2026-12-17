using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AntigravitySyncApp
{
    static class Program
    {
        private const int Port = 45170;
        private const string BaseUrl = "http://127.0.0.1:45170";
        private const string AppUserModelId = "Antigravity.Sync.Desktop";

        private const uint WM_SETICON = 0x0080;
        private const int ICON_SMALL = 0;
        private const int ICON_BIG = 1;
        private const int ICON_SMALL2 = 2;
        private const uint IMAGE_ICON = 1;
        private const uint LR_LOADFROMFILE = 0x0010;
        private const int SM_CXICON = 11;
        private const int SM_CYICON = 12;
        private const int SM_CXSMICON = 49;
        private const int SM_CYSMICON = 50;
        private const int SW_RESTORE = 9;
        private const ushort VT_LPWSTR = 31;

        private static Process _nodeProcess;
        private static NotifyIcon _trayIcon;
        private static Mutex _singleInstanceMutex;
        private static IntPtr _hIconSmall = IntPtr.Zero;
        private static IntPtr _hIconBig = IntPtr.Zero;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("shell32.dll")]
        private static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore propertyStore);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadImage(IntPtr hInst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PropVariant pvar);

        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        private struct PropertyKey
        {
            public Guid fmtid;
            public uint pid;
            public PropertyKey(string guid, uint pid)
            {
                this.fmtid = new Guid(guid);
                this.pid = pid;
            }
        }

        [StructLayout(LayoutKind.Explicit, Size = 24)]
        private struct PropVariant
        {
            [FieldOffset(0)] public ushort vt;
            [FieldOffset(8)] public IntPtr pointerValue;
        }

        [ComImport]
        [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            int GetCount(out uint cProps);
            int GetAt(uint iProp, out PropertyKey pkey);
            int GetValue(ref PropertyKey key, out PropVariant pv);
            int SetValue(ref PropertyKey key, ref PropVariant pv);
            int Commit();
        }

        private static readonly Guid IID_IPropertyStore = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
        private static readonly PropertyKey PKEY_AppUserModel_ID = new PropertyKey("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3", 5);
        private static readonly PropertyKey PKEY_AppUserModel_RelaunchCommand = new PropertyKey("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3", 2);
        private static readonly PropertyKey PKEY_AppUserModel_RelaunchIconResource = new PropertyKey("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3", 3);
        private static readonly PropertyKey PKEY_AppUserModel_RelaunchDisplayNameResource = new PropertyKey("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3", 4);

        [STAThread]
        static void Main()
        {
            try { SetCurrentProcessExplicitAppUserModelID(AppUserModelId); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            LoadNativeIcons();

            bool createdNew;
            _singleInstanceMutex = new Mutex(true, "Local\\AntigravitySyncDesktopAppMutex", out createdNew);
            if (!createdNew)
            {
                // Already running — focus existing window if open, else launch a fresh standalone window!
                if (!FocusExistingAppWindow())
                {
                    OpenAppWindow(true);
                }
                ReleaseNativeIcons();
                return;
            }

            try
            {
                if (!IsServerAlive())
                {
                    StartNodeBackend();
                    WaitForServer(10000);
                }

                string appDir = AppDomain.CurrentDomain.BaseDirectory;
                string icoPath = Path.Combine(appDir, "antigravity.ico");
                Icon appIcon = File.Exists(icoPath) ? new Icon(icoPath) : SystemIcons.Application;

                ContextMenuStrip menu = new ContextMenuStrip();
                menu.Items.Add("Open Antigravity Sync", null, delegate { OpenAppWindow(false); });
                menu.Items.Add("Sync All Now", null, delegate { TriggerSyncAll(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Exit Antigravity Sync", null, delegate { ExitApp(); });

                _trayIcon = new NotifyIcon();
                _trayIcon.Text = "Antigravity Sync (Laptop <-> Android)";
                _trayIcon.Icon = appIcon;
                _trayIcon.ContextMenuStrip = menu;
                _trayIcon.Visible = true;
                _trayIcon.DoubleClick += delegate { OpenAppWindow(false); };

                OpenAppWindow(false);
                Application.Run();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Failed to start Antigravity Sync:\n\n" + ex.Message,
                    "Antigravity Sync", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitApp();
            }
            finally
            {
                ReleaseNativeIcons();
                if (_singleInstanceMutex != null)
                {
                    try { _singleInstanceMutex.ReleaseMutex(); } catch { }
                    _singleInstanceMutex.Dispose();
                }
            }
        }

        private static void LoadNativeIcons()
        {
            try
            {
                string icoPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "antigravity.ico");
                if (!File.Exists(icoPath)) return;
                int smW = Math.Max(16, GetSystemMetrics(SM_CXSMICON));
                int smH = Math.Max(16, GetSystemMetrics(SM_CYSMICON));
                int bigW = Math.Max(32, GetSystemMetrics(SM_CXICON));
                int bigH = Math.Max(32, GetSystemMetrics(SM_CYICON));
                _hIconSmall = LoadImage(IntPtr.Zero, icoPath, IMAGE_ICON, smW, smH, LR_LOADFROMFILE);
                _hIconBig = LoadImage(IntPtr.Zero, icoPath, IMAGE_ICON, bigW, bigH, LR_LOADFROMFILE);
            }
            catch { }
        }

        private static void ReleaseNativeIcons()
        {
            try
            {
                if (_hIconSmall != IntPtr.Zero) { DestroyIcon(_hIconSmall); _hIconSmall = IntPtr.Zero; }
                if (_hIconBig != IntPtr.Zero) { DestroyIcon(_hIconBig); _hIconBig = IntPtr.Zero; }
            }
            catch { }
        }

        private static IntPtr FindAppWindow()
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLength(hWnd);
                if (len <= 0 || len > 256) return true;
                StringBuilder sb = new StringBuilder(len + 1);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (title.IndexOf("Antigravity Sync", StringComparison.OrdinalIgnoreCase) >= 0 &&
                    title.IndexOf("Setup", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private static bool FocusExistingAppWindow()
        {
            IntPtr hwnd = FindAppWindow();
            if (hwnd == IntPtr.Zero) return false;
            ApplyWindowBranding(hwnd);
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            return true;
        }

        private static void SetStoreString(IPropertyStore store, PropertyKey key, string value)
        {
            PropVariant pv = new PropVariant();
            pv.vt = VT_LPWSTR;
            pv.pointerValue = Marshal.StringToCoTaskMemUni(value);
            try
            {
                PropertyKey k = key;
                store.SetValue(ref k, ref pv);
            }
            finally
            {
                PropVariantClear(ref pv);
            }
        }

        private static void ApplyWindowBranding(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                if (_hIconSmall != IntPtr.Zero)
                {
                    SendMessage(hwnd, WM_SETICON, (IntPtr)ICON_SMALL, _hIconSmall);
                    SendMessage(hwnd, WM_SETICON, (IntPtr)ICON_SMALL2, _hIconSmall);
                }
                if (_hIconBig != IntPtr.Zero)
                {
                    SendMessage(hwnd, WM_SETICON, (IntPtr)ICON_BIG, _hIconBig);
                }
            }
            catch { }

            try
            {
                string appDir = AppDomain.CurrentDomain.BaseDirectory;
                string exePath = Path.Combine(appDir, "AntigravitySync.exe");
                string icoPath = Path.Combine(appDir, "antigravity.ico");
                Guid iid = IID_IPropertyStore;
                IPropertyStore store;
                if (SHGetPropertyStoreForWindow(hwnd, ref iid, out store) == 0 && store != null)
                {
                    try
                    {
                        SetStoreString(store, PKEY_AppUserModel_ID, AppUserModelId);
                        if (File.Exists(exePath))
                            SetStoreString(store, PKEY_AppUserModel_RelaunchCommand, "\"" + exePath + "\"");
                        SetStoreString(store, PKEY_AppUserModel_RelaunchDisplayNameResource, "Antigravity Sync");
                        if (File.Exists(icoPath))
                            SetStoreString(store, PKEY_AppUserModel_RelaunchIconResource, icoPath + ",0");
                        store.Commit();
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(store);
                    }
                }
            }
            catch { }
        }

        private static void ApplyIconWatcher(bool waitBlocking)
        {
            Action work = delegate
            {
                IntPtr appliedHwnd = IntPtr.Zero;
                Stopwatch sw = Stopwatch.StartNew();
                // Wait up to 8s for Edge/Chrome --app window to appear, then reinforce WM_SETICON
                // a few times after page load so Chromium's favicon refresh never overwrites it with a globe.
                while (sw.ElapsedMilliseconds < 8500)
                {
                    IntPtr hwnd = FindAppWindow();
                    if (hwnd != IntPtr.Zero)
                    {
                        ApplyWindowBranding(hwnd);
                        if (appliedHwnd == IntPtr.Zero) appliedHwnd = hwnd;
                    }
                    Thread.Sleep(appliedHwnd == IntPtr.Zero ? 140 : 600);
                }
            };

            if (waitBlocking) work();
            else ThreadPool.QueueUserWorkItem(delegate { work(); });
        }

        private static void StartNodeBackend()
        {
            string appDir = AppDomain.CurrentDomain.BaseDirectory;
            string bundledNode = Path.Combine(appDir, "runtime", "node.exe");
            string nodeExe = File.Exists(bundledNode) ? bundledNode : "node";
            string scriptPath = Path.Combine(appDir, "app", "bin", "agy-sync.js");

            if (!File.Exists(scriptPath))
            {
                throw new FileNotFoundException("Sync backend script missing: " + scriptPath);
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "\"" + scriptPath + "\" ui --no-open --port " + Port;
            psi.WorkingDirectory = Path.Combine(appDir, "app");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            _nodeProcess = Process.Start(psi);
        }

        private static bool IsServerAlive()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(BaseUrl + "/api/status");
                req.Timeout = 800;
                req.Method = "GET";
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return ((int)resp.StatusCode) >= 200 && ((int)resp.StatusCode) < 300;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void WaitForServer(int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (IsServerAlive()) return;
                Thread.Sleep(150);
            }
            throw new Exception("Local sync backend did not start within " + (timeoutMs / 1000) + "s.");
        }

        private static void OpenAppWindow(bool waitForIcon)
        {
            if (FocusExistingAppWindow()) return;

            // Prefer standalone app-mode window via Edge or Chrome (no address bar / tabs!)
            string[] browsers = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Google", "Chrome", "Application", "chrome.exe")
            };

            string profileDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AntigravitySync", "AppProfile");
            foreach (string browser in browsers)
            {
                if (File.Exists(browser))
                {
                    try
                    {
                        Directory.CreateDirectory(profileDir);
                        ProcessStartInfo psi = new ProcessStartInfo();
                        psi.FileName = browser;
                        psi.Arguments = "--app=\"" + BaseUrl + "\" --user-data-dir=\"" + profileDir + "\" --window-size=1040,840 --no-first-run";
                        psi.UseShellExecute = false;
                        Process.Start(psi);
                        ApplyIconWatcher(waitForIcon);
                        return;
                    }
                    catch { }
                }
            }

            // Fallback: default browser
            try { Process.Start(new ProcessStartInfo(BaseUrl) { UseShellExecute = true }); } catch { }
        }

        private static void TriggerSyncAll()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (_trayIcon != null)
                        _trayIcon.ShowBalloonTip(2500, "Antigravity Sync", "Syncing chats and all project repositories...", ToolTipIcon.Info);

                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(BaseUrl + "/api/sync");
                    req.Method = "POST";
                    req.ContentType = "application/json";
                    req.Timeout = 300000;
                    byte[] body = System.Text.Encoding.UTF8.GetBytes("{\"direction\":\"bidirectional\"}");
                    using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
                    {
                        string text = sr.ReadToEnd();
                        bool ok = text.Contains("\"ok\":true");
                        if (_trayIcon != null)
                            _trayIcon.ShowBalloonTip(3500, "Antigravity Sync",
                                ok ? "Sync completed successfully!" : "Sync finished with warnings — open app to view log.",
                                ok ? ToolTipIcon.Info : ToolTipIcon.Warning);
                    }
                }
                catch (Exception ex)
                {
                    if (_trayIcon != null)
                        _trayIcon.ShowBalloonTip(3500, "Antigravity Sync", "Sync failed: " + ex.Message, ToolTipIcon.Error);
                }
            });
        }

        private static void ExitApp()
        {
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                    _trayIcon = null;
                }
            }
            catch { }

            try
            {
                if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                    _nodeProcess.WaitForExit(1500);
                }
            }
            catch { }

            ReleaseNativeIcons();
            Application.Exit();
        }
    }
}
