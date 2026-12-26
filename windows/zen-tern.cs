// Zen (Tern) launcher and memory squeezer for Windows. Compiled on your PC by
// install.ps1 with the C# compiler that is part of Windows (.NET Framework).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Tern
{
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool EmptyWorkingSet(IntPtr h);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr h, out Counters c, uint size);

    [StructLayout(LayoutKind.Sequential)]
    struct Counters
    {
        public uint cb, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage,
            QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage, PrivateUsage;
    }

    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);

    const uint QUERY = 0x1000, READ = 0x0010, SET_QUOTA = 0x0100, QUERY_FULL = 0x0400;
    const double MB = 1048576.0;
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
    static readonly string App = Path.Combine(Root, "app");
    static readonly string Zen = Path.Combine(App, "zen.exe");

    static string ProfileDir()
    {
        string p = Environment.GetEnvironmentVariable("TERN_PROFILE");
        return string.IsNullOrEmpty(p) ? Path.Combine(Root, "profile") : p;
    }

    // Only processes that run from our own app folder. Never anything else.
    static List<int> Mine()
    {
        var list = new List<int>();
        foreach (string name in new[] { "zen", "plugin-container" })
            foreach (Process p in Process.GetProcessesByName(name))
            {
                using (p)
                {
                    IntPtr h = OpenProcess(QUERY, false, p.Id);
                    if (h == IntPtr.Zero) continue;
                    var sb = new StringBuilder(1024);
                    uint n = 1024;
                    if (QueryFullProcessImageName(h, 0, sb, ref n) &&
                        sb.ToString().StartsWith(App + "\\", StringComparison.OrdinalIgnoreCase))
                        list.Add(p.Id);
                    CloseHandle(h);
                }
            }
        return list;
    }

    static bool Info(int pid, out double ws, out double commit)
    {
        ws = commit = 0;
        IntPtr h = OpenProcess(QUERY, false, pid);
        if (h == IntPtr.Zero) return false;
        Counters c;
        bool ok = GetProcessMemoryInfo(h, out c, (uint)Marshal.SizeOf(typeof(Counters)));
        CloseHandle(h);
        if (ok) { ws = c.WorkingSetSize.ToUInt64() / MB; commit = c.PrivateUsage.ToUInt64() / MB; }
        return ok;
    }

    static bool Trim(int pid)
    {
        IntPtr h = OpenProcess(QUERY_FULL | SET_QUOTA, false, pid);
        if (h == IntPtr.Zero) h = OpenProcess(QUERY | SET_QUOTA, false, pid);
        if (h == IntPtr.Zero) return false;
        bool ok = EmptyWorkingSet(h);
        CloseHandle(h);
        return ok;
    }

    // ---- Squeezer --------------------------------------------------------
    // Rule: never touch what you are using. A process is trimmed only when it
    // has done almost nothing for a while. The main window's process is trimmed
    // only while Zen is in the background. ZEN_TERN_SQUEEZE=max ignores this
    // and trims everything (lowest memory, but Zen gets sluggish).
    class State { public DateTime Next, Check, Busy; public double Before, Cpu = -1; public int Wait = 120; }
    public static int Trims, Refused;

    // Pure decision, so that it can be tested. Times are in seconds.
    public static bool ShouldTrim(bool max, bool front, bool main, double quietFor, double awayFor, double ws)
    {
        if (ws < 40) return false;
        if (max) return true;
        if (main) return !front && awayFor >= 60 && quietFor >= 20;
        return quietFor >= (front ? 60 : 30);
    }

    static bool Cpu(int pid, out double seconds, out long created)
    {
        seconds = 0; created = 0;
        IntPtr h = OpenProcess(QUERY, false, pid);
        if (h == IntPtr.Zero) return false;
        long x, k, u;
        bool ok = GetProcessTimes(h, out created, out x, out k, out u);
        CloseHandle(h);
        seconds = (k + u) / 1e7;
        return ok;
    }

    static void Squeeze(Func<bool> keepGoing)
    {
        bool max = Environment.GetEnvironmentVariable("ZEN_TERN_SQUEEZE") == "max";
        var all = new Dictionary<int, State>();
        DateTime lastFront = DateTime.UtcNow, last = DateTime.UtcNow;
        while (keepGoing())
        {
            Thread.Sleep(10000); // rarely, so that the helper itself costs no power
            var pids = Mine();
            foreach (int gone in new List<int>(all.Keys)) if (!pids.Contains(gone)) all.Remove(gone);
            DateTime now = DateTime.UtcNow;
            double span = Math.Max(1, (now - last).TotalSeconds);
            last = now;
            uint fg;
            GetWindowThreadProcessId(GetForegroundWindow(), out fg);
            bool front = pids.Contains((int)fg);
            if (front) lastFront = now;

            int main = 0;
            long oldest = long.MaxValue;
            foreach (int pid in pids)
            {
                double cpu; long born; State s;
                if (!Cpu(pid, out cpu, out born)) continue;
                if (born < oldest) { oldest = born; main = pid; } // Zen's first process owns the windows
                if (!all.TryGetValue(pid, out s)) all[pid] = s = new State { Next = now.AddSeconds(30), Busy = now };
                if (s.Cpu < 0 || (cpu - s.Cpu) / span > 0.01) s.Busy = now; // more than 1% of one core
                s.Cpu = cpu;
            }
            foreach (int pid in pids)
            {
                State s;
                double ws, commit;
                if (!all.TryGetValue(pid, out s) || !Info(pid, out ws, out commit)) continue;
                if (s.Before > 0)
                {
                    if (now < s.Check) continue;
                    s.Wait = ws > s.Before * 0.5 ? Math.Min(s.Wait * 2, 1800) : 120;
                    s.Next = now.AddSeconds(max ? 45 : s.Wait);
                    s.Before = 0;
                }
                if (now < s.Next) continue;
                if (!ShouldTrim(max, front, pid == main, (now - s.Busy).TotalSeconds, (now - lastFront).TotalSeconds, ws)) continue;
                if (Trim(pid)) { Trims++; s.Before = ws; s.Check = now.AddSeconds(12); }
                else { Refused++; s.Next = now.AddSeconds(300); }
                break; // one per round
            }
        }
    }

    // ---- Start -----------------------------------------------------------
    static string Quote(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in a)
        {
            if (c == '\\') { slashes++; continue; }
            sb.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            slashes = 0;
            sb.Append(c);
        }
        return sb.Append('\\', slashes * 2).Append('"').ToString();
    }

    static void StartZen(IEnumerable<string> args)
    {
        Directory.CreateDirectory(ProfileDir());
        Environment.SetEnvironmentVariable("MOZ_CRASHREPORTER_DISABLE", "1"); // inherited by Zen
        var sb = new StringBuilder("--profile " + Quote(ProfileDir()));
        foreach (string a in args) sb.Append(' ').Append(Quote(a));
        var si = new ProcessStartInfo(Zen, sb.ToString()) { UseShellExecute = false, WorkingDirectory = App };
        Process.Start(si).Dispose();
    }

    static int Launch(string[] args)
    {
        StartZen(args);
        if (Environment.GetEnvironmentVariable("ZEN_TERN_SQUEEZE") == "0") return 0;
        bool first;
        using (var m = new Mutex(true, @"Local\ZenTernSqueezer", out first))
        {
            if (!first) return 0; // another copy is already looking after Zen
            Thread.Sleep(5000);
            int empty = 0; // Zen restarts itself after updates: allow a gap
            Squeeze(delegate { empty = Mine().Count == 0 ? empty + 1 : 0; return empty < 2; });
        }
        return 0;
    }

    // ---- Numbers ---------------------------------------------------------
    // "Private working set" is the figure that Task Manager shows as Memory.
    static Dictionary<int, double> PrivateWs()
    {
        var d = new Dictionary<int, double>();
        try
        {
            using (var q = new System.Management.ManagementObjectSearcher(
                "SELECT IDProcess, WorkingSetPrivate FROM Win32_PerfRawData_PerfProc_Process"))
                foreach (System.Management.ManagementObject o in q.Get())
                    d[Convert.ToInt32(o["IDProcess"])] = Convert.ToDouble(o["WorkingSetPrivate"]) / MB;
        }
        catch (Exception) { }
        return d;
    }

    static double CompressionStore()
    {
        foreach (Process p in Process.GetProcessesByName("Memory Compression"))
            using (p) { try { return p.WorkingSet64 / MB; } catch (Exception) { } }
        return -1;
    }

    static double[] Sample(TextWriter detail)
    {
        double ram = 0, commit = 0, shared = 0;
        var priv = PrivateWs();
        if (detail != null) detail.WriteLine("  RAM MB  reserved MB  process");
        var pids = Mine();
        foreach (int pid in pids)
        {
            double ws, c, p;
            if (!Info(pid, out ws, out c)) continue;
            if (!priv.TryGetValue(pid, out p)) p = ws;
            ram += p; commit += c; shared += ws;
            if (detail != null) detail.WriteLine("{0,8:0} {1,12:0}  {2}", p, c, pid);
        }
        return new[] { ram, commit, shared, CompressionStore(), pids.Count };
    }

    static string Line(string name, double[] s)
    {
        return string.Format("{0,-18} RAM {1,5:0} MB | reserved {2,5:0} MB | Windows compression store {3,5} MB | {4} processes",
            name, s[0], s[1], s[3] < 0 ? "?" : s[3].ToString("0"), s[4]);
    }

    static int Ram()
    {
        if (Mine().Count == 0) { Console.WriteLine("Zen (Tern) is not running."); return 1; }
        double[] s = Sample(Console.Out);
        Console.WriteLine();
        Console.WriteLine(Line("Total", s));
        Console.WriteLine("RAM = what Task Manager shows. The compression store is shared by all of Windows.");
        return 0;
    }

    // ---- Test ------------------------------------------------------------
    static int Test(string file, bool quick)
    {
        if (Mine().Count > 0) { Console.WriteLine("Close Zen (Tern) first, then run this again."); return 1; }
        var log = new StringBuilder();
        Action<string> say = delegate(string line) { Console.WriteLine(line); log.AppendLine(line); };
        say("Zen (Tern) test, " + DateTime.Now.ToString("yyyy-MM-dd HH:mm") + ", " + Environment.OSVersion.VersionString +
            ", " + Environment.ProcessorCount + " threads");
        StartZen(new[] { "--new-tab", quick ? "about:blank" : "https://www.youtube.com/watch?v=aqz-KE-bpKQ" });
        if (!quick)
        {
            Console.WriteLine();
            Console.WriteLine("In the Zen window:");
            Console.WriteLine("  1. Finish Zen's welcome screen if it shows, and answer YouTube's cookie question.");
            Console.WriteLine("  2. Play the video. Set quality to 1080p60.");
            Console.WriteLine("  3. Right-click the video, choose \"Stats for nerds\", and leave it playing.");
            Console.Write("Then press Enter here. ");
            Console.ReadLine();
        }
        int gap = quick ? 1000 : 10000, a = quick ? 2 : 6, b = quick ? 3 : 18;
        Console.WriteLine("Measuring. Leave the video playing for about 4 minutes.");
        for (int i = 1; i <= a; i++) { Thread.Sleep(gap); say(Line("squeezer off", Sample(null))); }
        string d1 = quick ? "" : Ask("Dropped frames in \"Stats for nerds\" now (for example 3 / 5000): ");
        bool run = true;
        var t = new Thread(delegate() { try { Squeeze(delegate { return run; }); } catch (Exception e) { log.AppendLine("squeezer error: " + e.Message); } });
        t.IsBackground = true;
        t.Start();
        for (int i = 1; i <= b; i++) { Thread.Sleep(gap); say(Line("squeezer on " + i * gap / 1000 + " s", Sample(null))); }
        string d2 = quick ? "" : Ask("Dropped frames now: ");
        run = false;
        t.Join(5000);
        log.AppendLine("dropped before: " + d1 + " | after: " + d2 + " | trims " + Trims + ", refused " + Refused);
        var w = new StringWriter();
        Sample(w);
        log.Append(w);
        File.WriteAllText(file, log.ToString());
        Console.WriteLine();
        Console.WriteLine("Done. Results: " + file);
        return 0;
    }

    // Zen tests itself. Beside it, write down every 5 s what Task Manager shows.
    static int SelfTest(string file)
    {
        bool stock = Environment.GetEnvironmentVariable("TERN_TEST_MODE") == "stock";
        bool run = true;
        var t = new Thread(delegate()
        {
            var rows = new StringBuilder("unix_ms,task_manager_mb,working_set_mb,processes\r\n");
            while (run)
            {
                Thread.Sleep(5000);
                try
                {
                    double[] s = Sample(null);
                    long ms = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                    rows.Append(ms).Append(',').Append((long)s[0]).Append(',').Append((long)s[2]).Append(',').Append((long)s[4]).Append("\r\n");
                    File.WriteAllText(file + ".ram.csv", rows.ToString());
                }
                catch (Exception) { }
            }
        });
        t.IsBackground = true;
        t.Start();
        if (stock)
        {
            StartZen(new string[0]);
            Thread.Sleep(5000);
            for (int empty = 0; empty < 2; empty = Mine().Count == 0 ? empty + 1 : 0) Thread.Sleep(5000);
        }
        else Launch(new string[0]);
        run = false;
        t.Join(8000);
        return 0;
    }

    static string Ask(string q) { Console.Write(q); return Console.ReadLine(); }

    [STAThread]
    static int Main(string[] args)
    {
        if (!File.Exists(Zen)) { Console.WriteLine("Not found: " + Zen); return 2; }
        if (args.Length > 0 && args[0] == "--ram") return Ram();
        if (args.Length > 0 && args[0] == "--test")
            return Test(args.Length > 1 ? args[1] : Path.Combine(Root, "zen-tern-test.txt"), args.Length > 2 && args[2] == "quick");
        if (args.Length > 1 && args[0] == "--selftest")
        {
            if (Mine().Count > 0) { File.WriteAllText(args[1], "{\"state\": \"error: Zen (Tern) was already open\"}"); return 1; }
            Environment.SetEnvironmentVariable("TERN_TEST", args[1]); // Zen inherits it and tests itself
            return SelfTest(args[1]);
        }
        return Launch(args);
    }
}
