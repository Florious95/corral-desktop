# Watches and moves the window of the app under test. One JSON order per input line, one JSON answer per line.
# It speaks to that one window by its handle; it sends no mouse or keyboard input. The machine stays awake while it runs.
$ErrorActionPreference='Stop'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class PerfWin {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static IntPtr Find(uint pid) { IntPtr h = IntPtr.Zero; uint p; while ((h = FindWindowEx(IntPtr.Zero, h, "Tauri Window", null)) != IntPtr.Zero) { GetWindowThreadProcessId(h, out p); if (p == pid) return h; } return h; }
  public struct Box { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Box b);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);
}
'@
[void][PerfWin]::SetProcessDpiAwarenessContext([IntPtr](-4))
[void][PerfWin]::SetThreadExecutionState([uint32]2147483649)
function Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
# By class: with the window minimized, Windows calls a hidden helper window of the app its main one.
function Window($id) { $h=[PerfWin]::Find($id); if($h -eq [IntPtr]::Zero){ throw 'no window' }; $h }
function Tree($root) {
  $all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount,PrivatePageCount,CommandLine,CreationDate)
  $by=@{}; foreach($p in $all){ $k=[int]$p.ParentProcessId; if(-not $by[$k]){ $by[$k]=New-Object Collections.ArrayList }; [void]$by[$k].Add($p) }
  $queue=New-Object Collections.Queue; $all|Where-Object ProcessId -eq $root|ForEach-Object { $queue.Enqueue($_) }
  # A process number can be used again: a child is never older than its parent. The WSL launchers are counted by their ledger instead.
  while($queue.Count){ $p=$queue.Dequeue(); $p; foreach($c in @($by[[int]$p.ProcessId])){ if($c -and $c.Name -ne 'wsl.exe' -and $c.CreationDate -ge $p.CreationDate){ $queue.Enqueue($c) } } }
}
while($null -ne ($line=[Console]::In.ReadLine())) {
  try {
    $d=$line|ConvertFrom-Json
    $v=switch($d.op) {
      'facts' {
        $s=Get-CimInstance Win32_VideoController|Where-Object CurrentRefreshRate|Select-Object -First 1; $o=Get-CimInstance Win32_OperatingSystem
        @{ build=$o.BuildNumber; refresh=$s.CurrentRefreshRate; width=$s.CurrentHorizontalResolution; power=((powercfg /getactivescheme) -join ' ') -replace '.*: ',''; port9900InUse=[bool](Get-NetTCPConnection -State Listen -LocalPort 9900 -EA SilentlyContinue) }
      }
      'tree' {
        $t=@(Tree $d.pid); $ids=@($t|ForEach-Object { [int]$_.ProcessId })
        $m=$t|Measure-Object -Sum KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount,PrivatePageCount
        @{ at=Now; count=$t.Count; cpu=($m[0].Sum+$m[1].Sum)/10000; io=$m[2].Sum+$m[3].Sum; memory=$m[4].Sum
           reached9900=@(Get-NetTCPConnection -RemotePort 9900 -EA SilentlyContinue|Where-Object { $ids -contains $_.OwningProcess }).Count
           browser=($t|Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -notmatch '--type=' }|Select-Object -First 1).CommandLine }
      }
      'dpi' { [PerfWin]::GetDpiForWindow((Window $d.pid)) }
      'minimize' { $h=Window $d.pid; [void][PerfWin]::ShowWindowAsync($h,6); $end=(Get-Date).AddSeconds(3); while(-not [PerfWin]::IsIconic($h) -and (Get-Date) -lt $end){ Start-Sleep -m 20 }; [PerfWin]::IsIconic($h) }
      'restore' { $h=Window $d.pid; [void][PerfWin]::ShowWindowAsync($h,4); $end=(Get-Date).AddSeconds(3); while([PerfWin]::IsIconic($h) -and (Get-Date) -lt $end){ Start-Sleep -m 20 }; -not [PerfWin]::IsIconic($h) }
      'resize' {
        $h=Window $d.pid; $b=New-Object PerfWin+Box; [void][PerfWin]::GetWindowRect($h,[ref]$b); $w=$b.R-$b.L; $t=$b.B-$b.T
        for($i=1;$i -le $d.steps;$i++){ [void][PerfWin]::SetWindowPos($h,[IntPtr]::Zero,0,0,[int]($w+($d.w-$w)*$i/$d.steps),[int]($t+($d.h-$t)*$i/$d.steps),0x16); Start-Sleep -m 15 }
        Now
      }
      default { throw 'unknown order' }
    }
    $r=@{ ok=$true; v=$v }
  } catch { $r=@{ ok=$false; error="$($_.Exception.Message)" } }
  [Console]::Out.WriteLine(($r|ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush()
}
