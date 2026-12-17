using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AntigravitySyncSetup
{
    public class SetupForm : Form
    {
        private const string AppVersion = "2.6.1";
        private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\AntigravitySync";

        private TextBox _pathBox;
        private CheckBox _chkDesktop;
        private CheckBox _chkStartMenu;
        private CheckBox _chkLaunch;
        private ProgressBar _progress;
        private Label _statusLbl;
        private Button _installBtn;
        private Button _browseBtn;

        public SetupForm()
        {
            Text = "Antigravity Sync Setup v" + AppVersion;
            Width = 520;
            Height = 360;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(14, 19, 32);
            ForeColor = Color.FromArgb(241, 245, 249);
            Font = new Font("Segoe UI", 9.5f);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Label title = new Label();
            title.Text = "⇄  Antigravity Sync Installer";
            title.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(56, 189, 248);
            title.SetBounds(24, 20, 460, 34);
            Controls.Add(title);

            Label sub = new Label();
            sub.Text = "Standalone desktop app for syncing Antigravity chats & all project repositories\nbetween this Windows PC and Antigravity for Android. No Node.js install needed.";
            sub.ForeColor = Color.FromArgb(148, 163, 184);
            sub.SetBounds(24, 58, 460, 40);
            Controls.Add(sub);

            Label pathLbl = new Label();
            pathLbl.Text = "Install Location:";
            pathLbl.SetBounds(24, 110, 120, 20);
            Controls.Add(pathLbl);

            string defaultDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs", "AntigravitySync");

            _pathBox = new TextBox();
            _pathBox.Text = defaultDir;
            _pathBox.BackColor = Color.FromArgb(22, 30, 50);
            _pathBox.ForeColor = Color.White;
            _pathBox.BorderStyle = BorderStyle.FixedSingle;
            _pathBox.SetBounds(24, 134, 376, 26);
            Controls.Add(_pathBox);

            _browseBtn = new Button();
            _browseBtn.Text = "Browse...";
            _browseBtn.FlatStyle = FlatStyle.Flat;
            _browseBtn.BackColor = Color.FromArgb(30, 41, 68);
            _browseBtn.ForeColor = Color.White;
            _browseBtn.SetBounds(406, 133, 78, 27);
            _browseBtn.Click += delegate
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.SelectedPath = _pathBox.Text;
                    if (dlg.ShowDialog(this) == DialogResult.OK)
                        _pathBox.Text = Path.Combine(dlg.SelectedPath, "AntigravitySync");
                }
            };
            Controls.Add(_browseBtn);

            _chkDesktop = new CheckBox();
            _chkDesktop.Text = "Create Desktop shortcut";
            _chkDesktop.Checked = true;
            _chkDesktop.SetBounds(24, 174, 220, 24);
            Controls.Add(_chkDesktop);

            _chkStartMenu = new CheckBox();
            _chkStartMenu.Text = "Add to Start Menu";
            _chkStartMenu.Checked = true;
            _chkStartMenu.SetBounds(250, 174, 220, 24);
            Controls.Add(_chkStartMenu);

            _chkLaunch = new CheckBox();
            _chkLaunch.Text = "Launch Antigravity Sync after installation";
            _chkLaunch.Checked = true;
            _chkLaunch.SetBounds(24, 202, 360, 24);
            Controls.Add(_chkLaunch);

            _statusLbl = new Label();
            _statusLbl.Text = "Ready to install.";
            _statusLbl.ForeColor = Color.FromArgb(148, 163, 184);
            _statusLbl.SetBounds(24, 238, 460, 20);
            Controls.Add(_statusLbl);

            _progress = new ProgressBar();
            _progress.Style = ProgressBarStyle.Continuous;
            _progress.SetBounds(24, 262, 460, 10);
            Controls.Add(_progress);

            _installBtn = new Button();
            _installBtn.Text = "Install Antigravity Sync";
            _installBtn.FlatStyle = FlatStyle.Flat;
            _installBtn.FlatAppearance.BorderSize = 0;
            _installBtn.BackColor = Color.FromArgb(56, 189, 248);
            _installBtn.ForeColor = Color.FromArgb(8, 47, 73);
            _installBtn.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            _installBtn.SetBounds(300, 282, 184, 34);
            _installBtn.Click += OnInstallClick;
            Controls.Add(_installBtn);
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            string targetDir = _pathBox.Text.Trim();
            if (string.IsNullOrEmpty(targetDir)) return;

            _installBtn.Enabled = false;
            _browseBtn.Enabled = false;
            _pathBox.Enabled = false;

            bool makeDesktop = _chkDesktop.Checked;
            bool makeStart = _chkStartMenu.Checked;
            bool launchAfter = _chkLaunch.Checked;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    SetStatus("Stopping any running Antigravity Sync instance...", 10);
                    StopExistingProcesses(targetDir);

                    SetStatus("Extracting application and runtime files...", 30);
                    Directory.CreateDirectory(targetDir);
                    ExtractEmbeddedPayload(targetDir);

                    SetStatus("Creating shortcuts and registering app...", 80);
                    string exePath = Path.Combine(targetDir, "AntigravitySync.exe");
                    string icoPath = Path.Combine(targetDir, "antigravity.ico");
                    string uninstPath = Path.Combine(targetDir, "Uninstall.exe");

                    if (makeDesktop)
                    {
                        string deskLink = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                            "Antigravity Sync.lnk");
                        CreateShortcut(deskLink, exePath, targetDir, icoPath, "Antigravity Sync (Laptop <-> Android)");
                    }
                    if (makeStart)
                    {
                        string startLink = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
                            "Programs", "Antigravity Sync.lnk");
                        CreateShortcut(startLink, exePath, targetDir, icoPath, "Antigravity Sync (Laptop <-> Android)");
                    }

                    RegisterUninstaller(targetDir, exePath, icoPath, uninstPath);
                    ClearStaleBrowserFaviconCache();
                    SetStatus("Installation complete!", 100);

                    Invoke((Action)delegate
                    {
                        if (launchAfter && File.Exists(exePath))
                        {
                            Process.Start(new ProcessStartInfo(exePath) { WorkingDirectory = targetDir, UseShellExecute = true });
                        }
                        else
                        {
                            MessageBox.Show("Antigravity Sync installed successfully!\n\nLaunch it anytime from the Desktop or Start Menu.",
                                "Antigravity Sync Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        Close();
                    });
                }
                catch (Exception ex)
                {
                    Invoke((Action)delegate
                    {
                        _statusLbl.Text = "Error: " + ex.Message;
                        _statusLbl.ForeColor = Color.FromArgb(248, 113, 113);
                        _installBtn.Enabled = true;
                        _browseBtn.Enabled = true;
                        _pathBox.Enabled = true;
                        MessageBox.Show("Installation failed:\n\n" + ex.Message,
                            "Antigravity Sync Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    });
                }
            });
        }

        private void SetStatus(string msg, int pct)
        {
            if (IsHandleCreated)
            {
                Invoke((Action)delegate
                {
                    _statusLbl.Text = msg;
                    _progress.Value = Math.Max(0, Math.Min(100, pct));
                });
            }
        }

        private static void StopExistingProcesses(string targetDir)
        {
            foreach (string name in new string[] { "AntigravitySync", "node" })
            {
                try
                {
                    foreach (Process p in Process.GetProcessesByName(name))
                    {
                        try
                        {
                            string path = p.MainModule != null ? p.MainModule.FileName : "";
                            if (name == "AntigravitySync" || path.StartsWith(targetDir, StringComparison.OrdinalIgnoreCase))
                            {
                                p.Kill();
                                p.WaitForExit(1500);
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
            // Also kill any standalone node agy-sync ui on port 45170 cleanly via PowerShell if present
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("powershell.exe",
                    "-NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"Name='node.exe'\\\" | Where-Object { $_.CommandLine -like '*agy-sync.js*ui*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\"");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process proc = Process.Start(psi);
                if (proc != null) proc.WaitForExit(3000);
            }
            catch { }
            Thread.Sleep(400);
        }

        private void ExtractEmbeddedPayload(string targetDir)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream("payload.zip"))
            {
                if (stream == null) throw new Exception("Embedded application payload missing.");
                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = Math.Max(1, archive.Entries.Count);
                    int i = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        i++;
                        string rel = entry.FullName.Replace('/', '\\').TrimStart('\\');
                        if (string.IsNullOrEmpty(rel)) continue;
                        string dest = Path.GetFullPath(Path.Combine(targetDir, rel));
                        if (!dest.StartsWith(Path.GetFullPath(targetDir), StringComparison.OrdinalIgnoreCase)) continue;

                        if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\"))
                        {
                            Directory.CreateDirectory(dest);
                            continue;
                        }
                        string parent = Path.GetDirectoryName(dest);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                        entry.ExtractToFile(dest, true);

                        if (i % 5 == 0 || i == total)
                        {
                            SetStatus("Extracting " + entry.Name + "...", 30 + (i * 45) / total);
                        }
                    }
                }
            }
        }

        private static void ClearStaleBrowserFaviconCache()
        {
            try
            {
                string profDefault = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AntigravitySync", "AppProfile", "Default");
                foreach (string name in new string[] { "Favicons", "Favicons-journal" })
                {
                    string f = Path.Combine(profDefault, name);
                    if (File.Exists(f)) { try { File.Delete(f); } catch { } }
                }
            }
            catch { }
        }

        private static void CreateShortcut(string shortcutPath, string targetExe, string workDir, string iconPath, string desc)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic shortcut = shell.CreateShortcut(shortcutPath);
            shortcut.TargetPath = targetExe;
            shortcut.WorkingDirectory = workDir;
            shortcut.Description = desc;
            if (File.Exists(iconPath)) shortcut.IconLocation = iconPath + ",0";
            shortcut.Save();
        }

        private static void RegisterUninstaller(string installDir, string exePath, string iconPath, string uninstPath)
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallRegKey))
            {
                if (key == null) return;
                key.SetValue("DisplayName", "Antigravity Sync");
                key.SetValue("DisplayVersion", AppVersion);
                key.SetValue("Publisher", "Antigravity Android Open Source");
                key.SetValue("InstallLocation", installDir);
                key.SetValue("DisplayIcon", File.Exists(iconPath) ? iconPath : exePath);
                key.SetValue("UninstallString", "\"" + uninstPath + "\"");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                key.SetValue("EstimatedSize", 80000, RegistryValueKind.DWord);
            }
        }

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
        }
    }
}
