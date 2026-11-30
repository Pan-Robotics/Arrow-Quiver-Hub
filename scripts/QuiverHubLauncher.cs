// Quiver Hub launcher for Windows: QuiverHub.exe.
//
// A windowless executable (no console flash) that the Start Menu / Desktop
// shortcuts point at, and that can be double-clicked directly. It is compiled
// on the user's own machine by `pnpm app:install` (or `pnpm app:exe`) with the
// C# compiler that ships with Windows (.NET Framework 4.x), so there is nothing
// to download and no unsigned-download SmartScreen prompt.
//
//   QuiverHub.exe [start]        boot the server and open the browser (default)
//   QuiverHub.exe stop           stop the running Hub
//   QuiverHub.exe start 3005     ... on a fixed port (also --port=3005)
//
// It finds Node.js 22+ at click time (PATH, nvm-windows, the default install
// folders), so upgrading Node never breaks it, then runs scripts\launch.mjs or
// scripts\stop.mjs, which do the real work. Their output goes to
// data\launcher.log. Written for the in-box C# 5 compiler: no string
// interpolation, no ?. operator.

using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("Quiver Hub")]
[assembly: AssemblyProduct("Quiver Hub")]
[assembly: AssemblyDescription("Quiver UAV ground station launcher")]

static class QuiverHubLauncher
{
    const int MinNodeMajor = 22;
    const string Title = "Quiver Hub";

    [STAThread]
    static int Main(string[] args)
    {
        string action = "start";
        string port = null;
        foreach (string arg in args)
        {
            string a = arg.Trim();
            if (a.Equals("start", StringComparison.OrdinalIgnoreCase) || a.Equals("stop", StringComparison.OrdinalIgnoreCase))
                action = a.ToLowerInvariant();
            else if (a.StartsWith("--port=", StringComparison.OrdinalIgnoreCase) && IsPort(a.Substring(7)))
                port = a.Substring(7);
            else if (IsPort(a))
                port = a;
        }

        string root = FindRoot();
        if (root == null)
        {
            ShowError("The Quiver Hub files were not found next to this launcher (expected scripts\\launch.mjs).\n\n" +
                      "Run `pnpm app:install` in the Quiver Hub folder to recreate it.");
            return 1;
        }

        string node = FindNode();
        if (node == null)
        {
            ShowError("Quiver Hub needs Node.js " + MinNodeMajor + " or newer, and none was found.\n\n" +
                      "Install the current LTS from https://nodejs.org, then try again.");
            return 1;
        }

        string script = Path.Combine(Path.Combine(root, "scripts"), action == "stop" ? "stop.mjs" : "launch.mjs");
        ProcessStartInfo psi = new ProcessStartInfo(node, Quote(script));
        psi.WorkingDirectory = root;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        // Node writes UTF-8; the .NET default here is the legacy ANSI codepage.
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;
        string nodeBin = Path.Combine(Path.Combine(root, "node_modules"), ".bin");
        psi.EnvironmentVariables["PATH"] = Path.GetDirectoryName(node) + ";" + nodeBin + ";" + Environment.GetEnvironmentVariable("PATH");
        if (port != null) psi.EnvironmentVariables["QUIVER_PORT"] = port;

        StringBuilder log = new StringBuilder();
        object gate = new object();
        log.AppendLine("=== " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " QuiverHub.exe " + action +
                       (port != null ? " (port " + port + ")" : "") + " - node " + node + " ===");

        int exitCode;
        using (Process p = new Process())
        {
            p.StartInfo = psi;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (gate) log.AppendLine(e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (gate) log.AppendLine(e.Data); };
            try
            {
                p.Start();
            }
            catch (Exception ex)
            {
                ShowError("Could not start Node.js (" + node + "):\n\n" + ex.Message);
                return 1;
            }
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            // Wait for the launcher script itself, not for EOF on its output:
            // the detached Hub server it starts can inherit the pipe handles and
            // would otherwise keep this process waiting for as long as it runs.
            while (!p.WaitForExit(250)) { }
            System.Threading.Thread.Sleep(200); // let the last output lines arrive
            exitCode = p.ExitCode;
        }

        try
        {
            string dataDir = Path.Combine(root, "data");
            Directory.CreateDirectory(dataDir);
            lock (gate) File.AppendAllText(Path.Combine(dataDir, "launcher.log"), log.ToString());
        }
        catch
        {
            // logging is best-effort
        }
        // launch.mjs / stop.mjs report their own failures in a message box.
        return exitCode;
    }

    static bool IsPort(string s)
    {
        int n;
        return s.Length > 0 && s.Length <= 5 && int.TryParse(s, out n) && n > 0 && n < 65536;
    }

    /// The Quiver Hub folder: next to the exe, or its parent (exe kept in a subfolder).
    static string FindRoot()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        for (int i = 0; i < 2 && dir != null; i++)
        {
            if (File.Exists(Path.Combine(Path.Combine(dir, "scripts"), "launch.mjs"))) return dir;
            DirectoryInfo parent = Directory.GetParent(dir);
            dir = parent == null ? null : parent.FullName;
        }
        return null;
    }

    /// A node.exe of at least MinNodeMajor: PATH first, then the usual install locations.
    static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string entry in path.Split(';'))
        {
            string dir = entry.Trim().Trim('"');
            if (dir.Length == 0) continue;
            string candidate = SafeCombine(dir, "node.exe");
            if (candidate != null && NodeOk(candidate)) return candidate;
        }
        string[] extra = {
            SafeCombine(Environment.GetEnvironmentVariable("NVM_SYMLINK"), "node.exe"),
            SafeCombine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs\\node.exe"),
            SafeCombine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), "Programs\\nodejs\\node.exe"),
            SafeCombine(Environment.GetEnvironmentVariable("ProgramW6432"), "nodejs\\node.exe"),
        };
        foreach (string candidate in extra)
        {
            if (candidate != null && NodeOk(candidate)) return candidate;
        }
        return null;
    }

    static string SafeCombine(string dir, string file)
    {
        if (string.IsNullOrEmpty(dir)) return null;
        try { return Path.Combine(dir, file); } catch { return null; }
    }

    static bool NodeOk(string node)
    {
        if (!File.Exists(node)) return false;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(node, "-p \"process.versions.node.split('.')[0]\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            using (Process p = Process.Start(psi))
            {
                string output = p.StandardOutput.ReadToEnd().Trim();
                if (!p.WaitForExit(10000)) return false;
                int major;
                return p.ExitCode == 0 && int.TryParse(output, out major) && major >= MinNodeMajor;
            }
        }
        catch
        {
            return false;
        }
    }

    static string Quote(string s)
    {
        return "\"" + s + "\"";
    }

    static void ShowError(string message)
    {
        MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
