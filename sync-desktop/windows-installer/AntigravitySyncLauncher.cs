using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace AntigravitySyncApp
{
    static class Program
    {
        private const int Port = 45170;
        private const string BaseUrl = "http://127.0.0.1:45170";
        private static Process _nodeProcess;
        private static NotifyIcon _trayIcon;
        private static Mutex _singleInstanceMutex;

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            _singleInstanceMutex = new Mutex(true, "Local\\AntigravitySyncDesktopAppMutex", out createdNew);
            if (!createdNew)
            {
                // Already running — simply open the standalone app window!
                OpenAppWindow();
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
                menu.Items.Add("Open Antigravity Sync", null, delegate { OpenAppWindow(); });
                menu.Items.Add("Sync All Now", null, delegate { TriggerSyncAll(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Exit Antigravity Sync", null, delegate { ExitApp(); });

                _trayIcon = new NotifyIcon();
                _trayIcon.Text = "Antigravity Sync (Laptop <-> Android)";
                _trayIcon.Icon = appIcon;
                _trayIcon.ContextMenuStrip = menu;
                _trayIcon.Visible = true;
                _trayIcon.DoubleClick += delegate { OpenAppWindow(); };

                OpenAppWindow();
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
                if (_singleInstanceMutex != null)
                {
                    try { _singleInstanceMutex.ReleaseMutex(); } catch { }
                    _singleInstanceMutex.Dispose();
                }
            }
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

        private static void OpenAppWindow()
        {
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
                        psi.Arguments = "--app=\"" + BaseUrl + "\" --user-data-dir=\"" + profileDir + "\" --window-size=1020,820";
                        psi.UseShellExecute = false;
                        Process.Start(psi);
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

            Application.Exit();
        }
    }
}
