# Structural self-check: confirm the window is "single-row title bar + native button hot zones + edge resize".
# Usage (the default execution policy on this machine blocks unsigned scripts; Bypass is required):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify/check-window.ps1
# Criteria: client width == window width (system title bar removed by WM_NCCALCSIZE, only one row);
#           from-right 23/69/115px returns HTCLOSE/HTMAXBUTTON/HTMINBUTTON (native buttons + Snap);
#           four edges return HTLEFT/HTRIGHT/HTTOP/HTBOTTOM (edge resize).
param([string]$ProcessName = 'dsh-magica-pwa')
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class HTV {
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$p = Get-Process $ProcessName -ErrorAction Stop | Select-Object -First 1
$h = $p.MainWindowHandle
if ($h -eq 0) { throw "窗口还没创建" }
$wr = New-Object HTV+RECT; [HTV]::GetWindowRect($h, [ref]$wr) | Out-Null
$cr = New-Object HTV+RECT; [HTV]::GetClientRect($h, [ref]$cr) | Out-Null
"窗口 {0}x{1}  客户区 {2}x{3}" -f ($wr.Right-$wr.Left), ($wr.Bottom-$wr.Top), $cr.Right, $cr.Bottom
if (($wr.Right-$wr.Left) -ne $cr.Right) { "  警告：客户区与窗口不等宽（可能还有系统标题栏）" } else { "  单行标题栏：客户区 = 窗口 ✓" }
$names = @{1='HTCLIENT';8='HTMINBUTTON';9='HTMAXBUTTON';10='HTLEFT';11='HTRIGHT';12='HTTOP';15='HTBOTTOM';20='HTCLOSE'}
$y = $wr.Top + 16
foreach ($offset in 23,69,115) {
  $x = $wr.Right - $offset
  $lp = [IntPtr](($y -shl 16) -bor ($x -band 0xFFFF))
  $v = [int][HTV]::SendMessage($h, 0x0084, [IntPtr]::Zero, $lp)
  "  距右 {0,3}px -> {1}" -f $offset, $names[$v]
}
$mx = [int](($wr.Left+$wr.Right)/2); $my = [int](($wr.Top+$wr.Bottom)/2)
foreach ($case in @(@('左边缘',($wr.Left+2),$my), @('右边缘',($wr.Right-2),$my), @('上边缘',$mx,($wr.Top+2)), @('下边缘',$mx,($wr.Bottom-2)))) {
  $lp = [IntPtr]((($case[2]) -shl 16) -bor (($case[1]) -band 0xFFFF))
  $v = [int][HTV]::SendMessage($h, 0x0084, [IntPtr]::Zero, $lp)
  "  {0,-6} -> {1}" -f $case[0], $names[$v]
}
