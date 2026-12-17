using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AntigravitySyncUninstaller
{
    static class Program
    {
        private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\AntigravitySync";

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            DialogResult res = MessageBox.Show(
                "Uninstall Antigravity Sync from this PC?\n\n(Your sync config in %USERPROFILE%\\.gemini\\antigravity-sync will be kept safely.)",
                "Uninstall Antigravity Sync",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (res != DialogResult.Yes) return;

            string installDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');

            // Stop running app & bundled node processes from installDir
            KillRunning(installDir);

            // Remove shortcuts
            TryDelete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Antigravity Sync.lnk"));
            TryDelete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs", "Antigravity Sync.lnk"));
            string startDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs", "Antigravity Sync");
            try { if (Directory.Exists(startDir)) Directory.Delete(startDir, true); } catch { }

            // Remove Add/Remove Programs registry entry
            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false); } catch { }

            // Schedule self-deletion of installDir after exit
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "cmd.exe";
                psi.Arguments = "/c ping 127.0.0.1 -n 3 > nul & rmdir /s /q \"" + installDir + "\"";
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                psi.CreateNoWindow = true;
                Process.Start(psi);
            }
            catch { }

            MessageBox.Show("Antigravity Sync has been uninstalled.", "Antigravity Sync",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private static void KillRunning(string installDir)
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
                            if (name == "AntigravitySync" || path.StartsWith(installDir, StringComparison.OrdinalIgnoreCase))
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
        }

        private static void TryDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }
    }
}
