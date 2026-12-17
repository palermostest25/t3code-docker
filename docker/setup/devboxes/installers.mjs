// Generates self-contained onboarding installer scripts for Windows, Linux,
// and macOS Remote Dev Boxes. Each installer deploys a lightweight authenticated
// local agent with shell, file transfer, and interactive desktop computer-use
// endpoints, configured for auto-start on reboot and automatic crash recovery.
import { gzipSync } from 'node:zlib';

const AGENT_VERSION = '1.0.0';

function escapePsSingle(value) {
  return String(value ?? '').replace(/'/g, "''");
}

function escapeShSingle(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}

function windowsAgentPs1() {
  return String.raw`# T3 Code Remote Dev Box Agent (Windows Interactive Desktop)
# Runs in the user's interactive Session 1 so screenshots, mouse/keyboard input,
# GUI window control, PowerShell execution and file transfers all work natively.
param(
  [Parameter(Mandatory=$true)][string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class T3DesktopNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    public const uint WM_CLOSE = 0x0010;
    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x01000;
    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx, dy;
        public uint mouseData, dwFlags, time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk, wScan;
        public uint dwFlags, time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL, wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion u;
    }

    public class WindowInfo {
        public long Hwnd;
        public string Title;
        public string ProcessName;
        public int Pid;
        public int X, Y, Width, Height;
        public bool Focused;
    }

    public static void MouseEvent(uint flags, int data) {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].u.mi.dwFlags = flags;
        inp[0].u.mi.mouseData = unchecked((uint)data);
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void KeyVk(ushort vk, bool up, bool extended) {
        var inp = new INPUT[1];
        inp[0].type = INPUT_KEYBOARD;
        inp[0].u.ki.wVk = vk;
        inp[0].u.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TypeText(string text, int delayMs) {
        foreach (char c in text) {
            if (c == '\r') continue;
            if (c == '\n') {
                KeyVk(0x0D, false, false);
                KeyVk(0x0D, true, false);
            } else {
                var inp = new INPUT[2];
                inp[0].type = INPUT_KEYBOARD;
                inp[0].u.ki.wScan = (ushort)c;
                inp[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
                inp[1].type = INPUT_KEYBOARD;
                inp[1].u.ki.wScan = (ushort)c;
                inp[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
            }
            if (delayMs > 0) System.Threading.Thread.Sleep(delayMs);
        }
    }

    public static List<WindowInfo> ListWindows() {
        var list = new List<WindowInfo>();
        var fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;
            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            if (r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string pname = "";
            try { pname = Process.GetProcessById((int)pid).ProcessName; } catch {}
            list.Add(new WindowInfo {
                Hwnd = hWnd.ToInt64(),
                Title = title,
                ProcessName = pname,
                Pid = (int)pid,
                X = r.Left,
                Y = r.Top,
                Width = r.Right - r.Left,
                Height = r.Bottom - r.Top,
                Focused = (hWnd == fg)
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

[T3DesktopNative]::SetProcessDPIAware() | Out-Null

$cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$port = [int]$cfg.port
$expectedToken = [string]$cfg.token
$startedAt = [DateTimeOffset]::UtcNow

function Test-BearerToken {
  param([string]$AuthHeader)
  if ([string]::IsNullOrEmpty($AuthHeader) -or -not $AuthHeader.StartsWith('Bearer ')) { return $false }
  $given = $AuthHeader.Substring(7)
  if ($given.Length -ne $expectedToken.Length) { return $false }
  $diff = 0
  for ($i = 0; $i -lt $given.Length; $i++) {
    $diff = $diff -bor ([int][char]$given[$i] -bxor [int][char]$expectedToken[$i])
  }
  return ($diff -eq 0)
}

function Send-Json {
  param($Response, [int]$Status, $Obj)
  $Response.StatusCode = $Status
  $Response.ContentType = 'application/json; charset=utf-8'
  $bytes = [System.Text.Encoding]::UTF8.GetBytes(($Obj | ConvertTo-Json -Depth 10 -Compress))
  $Response.ContentLength64 = $bytes.Length
  $Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $Response.OutputStream.Close()
}

function Read-JsonBody {
  param($Request)
  $sr = New-Object System.IO.StreamReader($Request.InputStream, [System.Text.Encoding]::UTF8)
  $raw = $sr.ReadToEnd()
  $sr.Close()
  if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
  return ($raw | ConvertFrom-Json)
}

$VkMap = @{
  'backspace'=0x08; 'tab'=0x09; 'enter'=0x0D; 'return'=0x0D; 'shift'=0x10; 'ctrl'=0x11; 'control'=0x11;
  'alt'=0x12; 'pause'=0x13; 'capslock'=0x14; 'esc'=0x1B; 'escape'=0x1B; 'space'=0x20;
  'pageup'=0x21; 'pgup'=0x21; 'pagedown'=0x22; 'pgdn'=0x22; 'end'=0x23; 'home'=0x24;
  'left'=0x25; 'up'=0x26; 'right'=0x27; 'down'=0x28; 'printscreen'=0x2C; 'insert'=0x2D; 'delete'=0x2E; 'del'=0x2E;
  'win'=0x5B; 'lwin'=0x5B; 'meta'=0x5B; 'super'=0x5B; 'rwin'=0x5C;
  'f1'=0x70; 'f2'=0x71; 'f3'=0x72; 'f4'=0x73; 'f5'=0x74; 'f6'=0x75;
  'f7'=0x76; 'f8'=0x77; 'f9'=0x78; 'f10'=0x79; 'f11'=0x7A; 'f12'=0x7B;
  'plus'=0xBB; 'minus'=0xBD; 'comma'=0xBC; 'period'=0xBE; 'slash'=0xBF; 'semicolon'=0xBA; 'bracketleft'=0xDB; 'bracketright'=0xDD
}
$ExtendedKeys = [System.Collections.Generic.HashSet[int]]@(0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2D,0x2E,0x5B,0x5C)

function Resolve-Vk {
  param([string]$KeyName)
  $k = $KeyName.Trim().ToLowerInvariant()
  if ($VkMap.ContainsKey($k)) { return [uint16]$VkMap[$k] }
  if ($k.Length -eq 1) {
    $ch = [char]$k.ToUpperInvariant()[0]
    if (($ch -ge 'A' -and $ch -le 'Z') -or ($ch -ge '0' -and $ch -le '9')) {
      return [uint16][int]$ch
    }
  }
  throw "Unsupported key name: $KeyName"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://+:$port/")
try {
  $listener.Start()
} catch {
  $listener = New-Object System.Net.HttpListener
  $listener.Prefixes.Add("http://127.0.0.1:$port/")
  $listener.Start()
}

Write-Host "[t3-devbox] Listening on port $port (interactive=$($([Environment]::UserInteractive)))"

while ($listener.IsListening) {
  try {
    $ctx = $listener.GetContext()
    $req = $ctx.Request
    $res = $ctx.Response

    if (-not (Test-BearerToken $req.Headers['Authorization'])) {
      Send-Json $res 401 @{ ok = $false; error = 'Unauthorized' }
      continue
    }

    $path = $req.Url.AbsolutePath
    $method = $req.HttpMethod

    if ($method -eq 'GET' -and $path -eq '/health') {
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $uptime = [int]([DateTimeOffset]::UtcNow - $startedAt).TotalSeconds
      Send-Json $res 200 @{
        ok = $true
        version = '${AGENT_VERSION}'
        os = 'windows'
        arch = $env:PROCESSOR_ARCHITECTURE
        hostname = $env:COMPUTERNAME
        user = $env:USERNAME
        interactiveDesktop = [Environment]::UserInteractive
        screen = @{ width = $vs.Width; height = $vs.Height; x = $vs.X; y = $vs.Y }
        capabilities = @('shell', 'files', 'desktop')
        uptimeSec = $uptime
      }
      continue
    }

    if ($method -eq 'GET' -and $path -eq '/screenshot') {
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $rx = if ($req.QueryString['x']) { [int]$req.QueryString['x'] } else { $vs.X }
      $ry = if ($req.QueryString['y']) { [int]$req.QueryString['y'] } else { $vs.Y }
      $rw = if ($req.QueryString['width']) { [int]$req.QueryString['width'] } else { $vs.Width }
      $rh = if ($req.QueryString['height']) { [int]$req.QueryString['height'] } else { $vs.Height }
      $scale = if ($req.QueryString['scale']) { [double]$req.QueryString['scale'] } else { 1.0 }
      if ($scale -lt 0.1 -or $scale -gt 1.0) { $scale = 1.0 }
      $bmp = New-Object System.Drawing.Bitmap($rw, $rh)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($rx, $ry, 0, 0, $bmp.Size)
      $g.Dispose()
      $outBmp = $bmp
      if ($scale -lt 0.999) {
        $nw = [Math]::Max(1, [int][Math]::Round($rw * $scale))
        $nh = [Math]::Max(1, [int][Math]::Round($rh * $scale))
        $outBmp = New-Object System.Drawing.Bitmap($nw, $nh)
        $g2 = [System.Drawing.Graphics]::FromImage($outBmp)
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.DrawImage($bmp, 0, 0, $nw, $nh)
        $g2.Dispose()
        $bmp.Dispose()
      }
      $ms = New-Object System.IO.MemoryStream
      $outBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $png = $ms.ToArray()
      $iw = $outBmp.Width
      $ih = $outBmp.Height
      $ms.Dispose()
      $outBmp.Dispose()
      $res.StatusCode = 200
      $res.ContentType = 'image/png'
      $res.Headers.Add('X-Screen-Width', [string]$vs.Width)
      $res.Headers.Add('X-Screen-Height', [string]$vs.Height)
      $res.Headers.Add('X-Image-Width', [string]$iw)
      $res.Headers.Add('X-Image-Height', [string]$ih)
      $res.ContentLength64 = $png.Length
      $res.OutputStream.Write($png, 0, $png.Length)
      $res.OutputStream.Close()
      continue
    }

    if ($method -eq 'GET' -and $path -eq '/windows') {
      $wins = [T3DesktopNative]::ListWindows() | ForEach-Object {
        @{ hwnd = $_.Hwnd; title = $_.Title; processName = $_.ProcessName; pid = $_.Pid;
           bounds = @{ x = $_.X; y = $_.Y; width = $_.Width; height = $_.Height }; focused = $_.Focused }
      }
      Send-Json $res 200 @{ ok = $true; windows = @($wins) }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/window/focus') {
      $body = Read-JsonBody $req
      $wins = [T3DesktopNative]::ListWindows()
      $match = $null
      foreach ($w in $wins) {
        if ($body.hwnd -and $w.Hwnd -eq [long]$body.hwnd) { $match = $w; break }
        if ($body.pid -and $w.Pid -eq [int]$body.pid) { $match = $w; break }
        if ($body.title -and $w.Title.IndexOf([string]$body.title, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $match = $w; break }
      }
      if (-not $match) { Send-Json $res 404 @{ ok = $false; error = 'Window not found' }; continue }
      $h = [IntPtr]$match.Hwnd
      $act = if ($body.action) { [string]$body.action } else { 'focus' }
      switch ($act) {
        'maximize' { [T3DesktopNative]::ShowWindow($h, 3) | Out-Null; [T3DesktopNative]::SetForegroundWindow($h) | Out-Null }
        'minimize' { [T3DesktopNative]::ShowWindow($h, 6) | Out-Null }
        'restore'  { [T3DesktopNative]::ShowWindow($h, 9) | Out-Null; [T3DesktopNative]::SetForegroundWindow($h) | Out-Null }
        'close'    { [T3DesktopNative]::PostMessage($h, [T3DesktopNative]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
        default    { [T3DesktopNative]::ShowWindow($h, 9) | Out-Null; [T3DesktopNative]::SetForegroundWindow($h) | Out-Null }
      }
      Send-Json $res 200 @{ ok = $true; action = $act; window = @{ hwnd = $match.Hwnd; title = $match.Title; pid = $match.Pid } }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/app/launch') {
      $body = Read-JsonBody $req
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = [string]$body.target
      if ($body.args -and $body.args.Count -gt 0) { $psi.Arguments = ($body.args -join ' ') }
      if ($body.cwd) { $psi.WorkingDirectory = [string]$body.cwd }
      $psi.UseShellExecute = $true
      $proc = [System.Diagnostics.Process]::Start($psi)
      Send-Json $res 200 @{ ok = $true; pid = $(if ($proc) { $proc.Id } else { $null }); target = $psi.FileName }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/input/mouse') {
      $body = Read-JsonBody $req
      $act = [string]$body.action
      if ($null -ne $body.x -and $null -ne $body.y) {
        [T3DesktopNative]::SetCursorPos([int]$body.x, [int]$body.y) | Out-Null
      }
      switch ($act) {
        'move'         { }
        'click'        { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTDOWN, 0); [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTUP, 0) }
        'double_click' {
          for ($i = 0; $i -lt 2; $i++) {
            [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTDOWN, 0)
            [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTUP, 0)
            Start-Sleep -Milliseconds 60
          }
        }
        'right_click'  { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_RIGHTDOWN, 0); [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_RIGHTUP, 0) }
        'middle_click' { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_MIDDLEDOWN, 0); [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_MIDDLEUP, 0) }
        'down'         { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTDOWN, 0) }
        'up'           { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTUP, 0) }
        'drag'         {
          [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTDOWN, 0)
          Start-Sleep -Milliseconds 80
          [T3DesktopNative]::SetCursorPos([int]$body.toX, [int]$body.toY) | Out-Null
          Start-Sleep -Milliseconds 80
          [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_LEFTUP, 0)
        }
        'scroll'       {
          $dy = if ($null -ne $body.deltaY) { [int]$body.deltaY } else { 0 }
          $dx = if ($null -ne $body.deltaX) { [int]$body.deltaX } else { 0 }
          if ($dy -ne 0) { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_WHEEL, $dy * 120) }
          if ($dx -ne 0) { [T3DesktopNative]::MouseEvent([T3DesktopNative]::MOUSEEVENTF_HWHEEL, $dx * 120) }
        }
        default        { throw "Unsupported mouse action: $act" }
      }
      Send-Json $res 200 @{ ok = $true; action = $act }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/input/keyboard') {
      $body = Read-JsonBody $req
      $act = [string]$body.action
      switch ($act) {
        'type' {
          $delay = if ($null -ne $body.delayMs) { [int]$body.delayMs } else { 5 }
          [T3DesktopNative]::TypeText([string]$body.text, $delay)
        }
        'key' {
          $vk = Resolve-Vk ([string]$body.key)
          $ext = $ExtendedKeys.Contains([int]$vk)
          [T3DesktopNative]::KeyVk($vk, $false, $ext)
          [T3DesktopNative]::KeyVk($vk, $true, $ext)
        }
        'hotkey' {
          $parts = if ($body.keys) { @($body.keys) } else { ([string]$body.key).Split('+') }
          $vks = @()
          foreach ($p in $parts) { $vks += (Resolve-Vk ([string]$p)) }
          foreach ($vk in $vks) { [T3DesktopNative]::KeyVk($vk, $false, $ExtendedKeys.Contains([int]$vk)) }
          Start-Sleep -Milliseconds 30
          for ($i = $vks.Count - 1; $i -ge 0; $i--) {
            $vk = $vks[$i]
            [T3DesktopNative]::KeyVk($vk, $true, $ExtendedKeys.Contains([int]$vk))
          }
        }
        default { throw "Unsupported keyboard action: $act" }
      }
      Send-Json $res 200 @{ ok = $true; action = $act }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/exec') {
      $body = Read-JsonBody $req
      $cmd = [string]$body.command
      $shell = if ($body.shell) { [string]$body.shell } else { 'powershell' }
      $timeoutMs = if ($body.timeoutMs) { [int]$body.timeoutMs } else { 120000 }
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      if ($shell -eq 'cmd') {
        $psi.FileName = 'cmd.exe'
        $psi.Arguments = '/d /s /c "' + $cmd + '"'
      } else {
        $pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
        $psi.FileName = if ($pwsh) { $pwsh.Source } else { 'powershell.exe' }
        $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($cmd))
        $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $enc"
      }
      if ($body.cwd) { $psi.WorkingDirectory = [string]$body.cwd }
      $psi.UseShellExecute = $false
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.CreateNoWindow = $true
      if ($body.env) {
        foreach ($prop in $body.env.PSObject.Properties) {
          $psi.EnvironmentVariables[$prop.Name] = [string]$prop.Value
        }
      }
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $proc = [System.Diagnostics.Process]::Start($psi)
      $outTask = $proc.StandardOutput.ReadToEndAsync()
      $errTask = $proc.StandardError.ReadToEndAsync()
      $exited = $proc.WaitForExit($timeoutMs)
      $timedOut = $false
      if (-not $exited) {
        $timedOut = $true
        try { $proc.Kill() } catch {}
      }
      $sw.Stop()
      $stdout = try { $outTask.GetAwaiter().GetResult() } catch { '' }
      $stderr = try { $errTask.GetAwaiter().GetResult() } catch { '' }
      Send-Json $res 200 @{
        ok = (-not $timedOut -and $proc.ExitCode -eq 0)
        exitCode = $(if ($timedOut) { -1 } else { $proc.ExitCode })
        stdout = $stdout
        stderr = $stderr
        timedOut = $timedOut
        durationMs = [int]$sw.ElapsedMilliseconds
      }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/files/upload') {
      $body = Read-JsonBody $req
      $target = [Environment]::ExpandEnvironmentVariables([string]$body.path)
      $parent = Split-Path -Parent $target
      if ($parent -and ($body.mkdir -ne $false) -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      $bytes = [Convert]::FromBase64String([string]$body.contentBase64)
      $tmp = "$target.t3tmp.$([Guid]::NewGuid().ToString('N'))"
      [System.IO.File]::WriteAllBytes($tmp, $bytes)
      Move-Item -LiteralPath $tmp -Destination $target -Force
      Send-Json $res 200 @{ ok = $true; path = $target; bytes = $bytes.Length }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/files/download') {
      $body = Read-JsonBody $req
      $target = [Environment]::ExpandEnvironmentVariables([string]$body.path)
      $maxBytes = if ($body.maxBytes) { [long]$body.maxBytes } else { 52428800 }
      if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { Send-Json $res 404 @{ ok = $false; error = 'File not found' }; continue }
      $fi = Get-Item -LiteralPath $target
      if ($fi.Length -gt $maxBytes) { Send-Json $res 413 @{ ok = $false; error = "File exceeds $maxBytes byte limit" }; continue }
      $bytes = [System.IO.File]::ReadAllBytes($target)
      Send-Json $res 200 @{ ok = $true; path = $target; size = $bytes.Length; contentBase64 = [Convert]::ToBase64String($bytes) }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/files/list') {
      $body = Read-JsonBody $req
      $target = [Environment]::ExpandEnvironmentVariables([string]$body.path)
      if (-not (Test-Path -LiteralPath $target -PathType Container)) { Send-Json $res 404 @{ ok = $false; error = 'Directory not found' }; continue }
      $entries = Get-ChildItem -LiteralPath $target -Force | ForEach-Object {
        @{ name = $_.Name; type = $(if ($_.PSIsContainer) { 'dir' } else { 'file' }); size = $(if ($_.PSIsContainer) { 0 } else { $_.Length }); mtime = $_.LastWriteTimeUtc.ToString('o') }
      }
      Send-Json $res 200 @{ ok = $true; path = $target; entries = @($entries) }
      continue
    }

    if ($method -eq 'POST' -and $path -eq '/files/delete') {
      $body = Read-JsonBody $req
      $target = [Environment]::ExpandEnvironmentVariables([string]$body.path)
      if (-not (Test-Path -LiteralPath $target)) { Send-Json $res 404 @{ ok = $false; error = 'Path not found' }; continue }
      Remove-Item -LiteralPath $target -Force -Recurse:([bool]$body.recursive)
      Send-Json $res 200 @{ ok = $true; path = $target; deleted = $true }
      continue
    }

    Send-Json $res 404 @{ ok = $false; error = "Unknown endpoint: $method $path" }
  } catch {
    try { Send-Json $ctx.Response 500 @{ ok = $false; error = $_.Exception.Message } } catch {}
  }
}
`;
}

function unixAgentPy() {
  return `#!/usr/bin/env python3
"""T3 Code Remote Dev Box Agent (Linux & macOS)."""
import base64
import hmac
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "${AGENT_VERSION}"
CONFIG_PATH = sys.argv[1]
with open(CONFIG_PATH, "r", encoding="utf-8") as f:
    CFG = json.load(f)

TOKEN = str(CFG["token"])
PORT = int(CFG["port"])
OS_NAME = "macos" if sys.platform == "darwin" else "linux"
STARTED = time.time()


def has_cmd(name):
    return shutil.which(name) is not None


def detect_desktop():
    if OS_NAME == "macos":
        return has_cmd("screencapture")
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return False
    return any(has_cmd(c) for c in ("scrot", "gnome-screenshot", "import", "grim"))


def capture_screenshot(scale=1.0):
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tf:
        tmp = tf.name
    try:
        if OS_NAME == "macos":
            subprocess.run(["screencapture", "-x", tmp], check=True, timeout=15)
        elif has_cmd("scrot"):
            subprocess.run(["scrot", "-o", tmp], check=True, timeout=15)
        elif has_cmd("grim"):
            subprocess.run(["grim", tmp], check=True, timeout=15)
        elif has_cmd("gnome-screenshot"):
            subprocess.run(["gnome-screenshot", "-f", tmp], check=True, timeout=15)
        elif has_cmd("import"):
            subprocess.run(["import", "-window", "root", tmp], check=True, timeout=15)
        else:
            raise RuntimeError("No screenshot tool found (install scrot, grim, or imagemagick)")
        with open(tmp, "rb") as f:
            data = f.read()
        return data
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _auth(self):
        hdr = self.headers.get("Authorization", "")
        if not hdr.startswith("Bearer "):
            return False
        return hmac.compare_digest(hdr[7:], TOKEN)

    def _send_json(self, status, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        if not self._auth():
            return self._send_json(401, {"ok": False, "error": "Unauthorized"})
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/health":
            caps = ["shell", "files"] + (["desktop"] if detect_desktop() else [])
            return self._send_json(200, {
                "ok": True,
                "version": VERSION,
                "os": OS_NAME,
                "arch": platform.machine(),
                "hostname": platform.node(),
                "user": os.environ.get("USER", ""),
                "interactiveDesktop": detect_desktop(),
                "capabilities": caps,
                "uptimeSec": int(time.time() - STARTED),
            })
        if parsed.path == "/screenshot":
            try:
                png = capture_screenshot()
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(png)))
                self.end_headers()
                self.wfile.write(png)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/windows":
            windows = []
            try:
                if OS_NAME == "macos":
                    out = subprocess.check_output(
                        ["osascript", "-e", 'tell application "System Events" to get name of every process whose visible is true'],
                        text=True, timeout=10,
                    )
                    for name in [x.strip() for x in out.split(",") if x.strip()]:
                        windows.append({"title": name, "processName": name})
                elif has_cmd("wmctrl"):
                    out = subprocess.check_output(["wmctrl", "-lpG"], text=True, timeout=10)
                    for line in out.splitlines():
                        parts = line.split(None, 8)
                        if len(parts) >= 9:
                            windows.append({
                                "hwnd": parts[0],
                                "pid": int(parts[2]),
                                "bounds": {"x": int(parts[3]), "y": int(parts[4]), "width": int(parts[5]), "height": int(parts[6])},
                                "title": parts[8],
                            })
            except Exception as exc:
                return self._send_json(500, {"ok": False, "error": str(exc)})
            return self._send_json(200, {"ok": True, "windows": windows})
        self._send_json(404, {"ok": False, "error": f"Unknown endpoint: GET {parsed.path}"})

    def do_POST(self):
        if not self._auth():
            return self._send_json(401, {"ok": False, "error": "Unauthorized"})
        parsed = urllib.parse.urlparse(self.path)
        try:
            body = self._read_json()
            if parsed.path == "/exec":
                cmd = str(body["command"])
                shell = str(body.get("shell") or ("zsh" if OS_NAME == "macos" else "bash"))
                cwd = body.get("cwd") or None
                timeout_ms = int(body.get("timeoutMs") or 120000)
                env = os.environ.copy()
                for k, v in (body.get("env") or {}).items():
                    env[str(k)] = str(v)
                started = time.time()
                try:
                    proc = subprocess.run(
                        [shell, "-lc", cmd],
                        cwd=cwd,
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=timeout_ms / 1000.0,
                    )
                    return self._send_json(200, {
                        "ok": proc.returncode == 0,
                        "exitCode": proc.returncode,
                        "stdout": proc.stdout,
                        "stderr": proc.stderr,
                        "timedOut": False,
                        "durationMs": int((time.time() - started) * 1000),
                    })
                except subprocess.TimeoutExpired as exc:
                    return self._send_json(200, {
                        "ok": False,
                        "exitCode": -1,
                        "stdout": (exc.stdout or b"").decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or ""),
                        "stderr": (exc.stderr or b"").decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""),
                        "timedOut": True,
                        "durationMs": int((time.time() - started) * 1000),
                    })

            if parsed.path == "/app/launch":
                target = str(body["target"])
                args = [str(a) for a in (body.get("args") or [])]
                cwd = body.get("cwd") or None
                cmd = ["open", target, *args] if OS_NAME == "macos" else [target, *args]
                proc = subprocess.Popen(cmd, cwd=cwd, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return self._send_json(200, {"ok": True, "pid": proc.pid, "target": target})

            if parsed.path == "/window/focus":
                title = str(body.get("title") or "")
                action = str(body.get("action") or "focus")
                if OS_NAME == "macos" and title:
                    subprocess.run(["osascript", "-e", f'tell application "{title}" to activate'], check=True, timeout=10)
                elif has_cmd("wmctrl") and title:
                    flag = "-c" if action == "close" else "-a"
                    subprocess.run(["wmctrl", flag, title], check=True, timeout=10)
                else:
                    return self._send_json(400, {"ok": False, "error": "Install wmctrl (Linux) or pass an application name (macOS)"})
                return self._send_json(200, {"ok": True, "action": action, "title": title})

            if parsed.path == "/input/mouse":
                act = str(body.get("action") or "")
                x = body.get("x")
                y = body.get("y")
                if OS_NAME == "macos" and has_cmd("cliclick"):
                    mapping = {"move": "m", "click": "c", "double_click": "dc", "right_click": "rc"}
                    if act in mapping and x is not None and y is not None:
                        subprocess.run(["cliclick", f"{mapping[act]}:{int(x)},{int(y)}"], check=True, timeout=10)
                        return self._send_json(200, {"ok": True, "action": act})
                    raise RuntimeError(f"Unsupported macOS mouse action: {act}")
                if has_cmd("xdotool"):
                    if x is not None and y is not None:
                        subprocess.run(["xdotool", "mousemove", str(int(x)), str(int(y))], check=True, timeout=10)
                    if act == "click":
                        subprocess.run(["xdotool", "click", "1"], check=True, timeout=10)
                    elif act == "double_click":
                        subprocess.run(["xdotool", "click", "--repeat", "2", "1"], check=True, timeout=10)
                    elif act == "right_click":
                        subprocess.run(["xdotool", "click", "3"], check=True, timeout=10)
                    elif act == "middle_click":
                        subprocess.run(["xdotool", "click", "2"], check=True, timeout=10)
                    elif act == "scroll":
                        dy = int(body.get("deltaY") or 0)
                        btn = "4" if dy > 0 else "5"
                        subprocess.run(["xdotool", "click", "--repeat", str(max(1, abs(dy))), btn], check=True, timeout=10)
                    elif act == "drag":
                        subprocess.run(["xdotool", "mousedown", "1", "mousemove", str(int(body["toX"])), str(int(body["toY"])), "mouseup", "1"], check=True, timeout=10)
                    return self._send_json(200, {"ok": True, "action": act})
                raise RuntimeError("Install xdotool (Linux) or cliclick (macOS) for GUI mouse control")

            if parsed.path == "/input/keyboard":
                act = str(body.get("action") or "")
                if OS_NAME == "macos":
                    if act == "type":
                        text = str(body.get("text") or "").replace('\\\\', '\\\\\\\\').replace('"', '\\\\"')
                        subprocess.run(["osascript", "-e", f'tell application "System Events" to keystroke "{text}"'], check=True, timeout=15)
                        return self._send_json(200, {"ok": True, "action": act})
                    if has_cmd("cliclick") and body.get("key"):
                        subprocess.run(["cliclick", f"kp:{body['key']}"], check=True, timeout=10)
                        return self._send_json(200, {"ok": True, "action": act})
                    raise RuntimeError("Install cliclick for full macOS hotkey support")
                if has_cmd("xdotool"):
                    if act == "type":
                        subprocess.run(["xdotool", "type", "--clearmodifiers", "--", str(body.get("text") or "")], check=True, timeout=15)
                    elif act in ("key", "hotkey"):
                        keys = "+".join(body["keys"]) if body.get("keys") else str(body.get("key") or "")
                        subprocess.run(["xdotool", "key", "--clearmodifiers", keys], check=True, timeout=10)
                    return self._send_json(200, {"ok": True, "action": act})
                raise RuntimeError("Install xdotool for GUI keyboard control")

            if parsed.path == "/files/upload":
                target = os.path.expanduser(str(body["path"]))
                if body.get("mkdir", True):
                    parent = os.path.dirname(target)
                    if parent:
                        os.makedirs(parent, exist_ok=True)
                raw = base64.b64decode(str(body["contentBase64"]))
                tmp = f"{target}.t3tmp.{os.getpid()}.{time.time_ns()}"
                with open(tmp, "wb") as f:
                    f.write(raw)
                os.replace(tmp, target)
                return self._send_json(200, {"ok": True, "path": target, "bytes": len(raw)})

            if parsed.path == "/files/download":
                target = os.path.expanduser(str(body["path"]))
                max_bytes = int(body.get("maxBytes") or 52428800)
                if not os.path.isfile(target):
                    return self._send_json(404, {"ok": False, "error": "File not found"})
                if os.path.getsize(target) > max_bytes:
                    return self._send_json(413, {"ok": False, "error": f"File exceeds {max_bytes} byte limit"})
                with open(target, "rb") as f:
                    raw = f.read()
                return self._send_json(200, {"ok": True, "path": target, "size": len(raw), "contentBase64": base64.b64encode(raw).decode("ascii")})

            if parsed.path == "/files/list":
                target = os.path.expanduser(str(body["path"]))
                if not os.path.isdir(target):
                    return self._send_json(404, {"ok": False, "error": "Directory not found"})
                entries = []
                for entry in os.scandir(target):
                    st = entry.stat(follow_symlinks=False)
                    entries.append({
                        "name": entry.name,
                        "type": "dir" if entry.is_dir(follow_symlinks=False) else "file",
                        "size": 0 if entry.is_dir(follow_symlinks=False) else st.st_size,
                        "mtime": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)),
                    })
                return self._send_json(200, {"ok": True, "path": target, "entries": entries})

            if parsed.path == "/files/delete":
                target = os.path.expanduser(str(body["path"]))
                if not os.path.exists(target):
                    return self._send_json(404, {"ok": False, "error": "Path not found"})
                if os.path.isdir(target) and body.get("recursive"):
                    shutil.rmtree(target)
                elif os.path.isdir(target):
                    os.rmdir(target)
                else:
                    os.unlink(target)
                return self._send_json(200, {"ok": True, "path": target, "deleted": True})

            self._send_json(404, {"ok": False, "error": f"Unknown endpoint: POST {parsed.path}"})
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.serve_forever()
`;
}

// Windows dedicated agent machines. Everything here is plain PowerShell with no
// backslash escapes for JavaScript, so it is kept as raw text.
//
// T3DevBoxLogon checks a password the way Windows does at the sign-in screen
// (LogonUser) and keeps the automatic sign-in password where Winlogon reads it:
// the LSA secret DefaultPassword, encrypted by Windows, as Microsoft's own
// Autologon tool stores it, never as plain text in the registry.
const WINDOWS_LOGON_TYPE = String.raw`if (-not ('T3DevBoxLogon' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class T3DevBoxLogon {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  [StructLayout(LayoutKind.Sequential)]
  struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)]
  struct LsaAttributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
  [DllImport("advapi32.dll")]
  static extern uint LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")]
  static extern uint LsaStorePrivateData(IntPtr policy, ref LsaString key, IntPtr data);
  [DllImport("advapi32.dll")]
  static extern uint LsaNtStatusToWinError(uint status);
  [DllImport("advapi32.dll")]
  static extern uint LsaClose(IntPtr policy);

  public static bool Check(string user, string password) {
    IntPtr token;
    if (!LogonUser(user, ".", password, 2, 0, out token)) return false;
    CloseHandle(token);
    return true;
  }

  static LsaString Make(string value) {
    LsaString result = new LsaString();
    result.Buffer = Marshal.StringToHGlobalUni(value);
    result.Length = (ushort)(value.Length * 2);
    result.MaximumLength = (ushort)((value.Length + 1) * 2);
    return result;
  }

  // Stores an LSA secret, or deletes it when value is null.
  public static void Store(string key, string value) {
    LsaAttributes attributes = new LsaAttributes();
    attributes.Length = Marshal.SizeOf(typeof(LsaAttributes));
    IntPtr policy;
    uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x000F0FFF, out policy);
    if (status != 0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
    LsaString keyString = Make(key);
    LsaString dataString = new LsaString();
    IntPtr data = IntPtr.Zero;
    try {
      if (value != null) {
        dataString = Make(value);
        data = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(LsaString)));
        Marshal.StructureToPtr(dataString, data, false);
      }
      status = LsaStorePrivateData(policy, ref keyString, data);
      // Deleting a secret that is not there is fine.
      if (status != 0 && !(value == null && status == 0xC0000034)) throw new Win32Exception((int)LsaNtStatusToWinError(status));
    } finally {
      LsaClose(policy);
      Marshal.FreeHGlobal(keyString.Buffer);
      if (data != IntPtr.Zero) {
        Marshal.Copy(new byte[dataString.MaximumLength], 0, dataString.Buffer, dataString.MaximumLength);
        Marshal.FreeHGlobal(dataString.Buffer);
        Marshal.FreeHGlobal(data);
      }
    }
  }
}
'@
}
$T3Winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$T3UacPolicy = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$T3IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$T3UnattendedMarker = Join-Path (Join-Path $env:LOCALAPPDATA 'T3DevBox') 'unattended.json'
`;

// Runs before anything is written: a dedicated machine needs an elevated
// PowerShell, a local account, and that account's real password.
const WINDOWS_DEDICATED_CHECKS = String.raw`if (-not $T3IsAdmin) {
  throw 'This is a dedicated agent machine: open PowerShell with "Run as administrator" and paste the command again. Nothing was changed.'
}
$T3LocalUser = Get-LocalUser -Name $env:USERNAME -ErrorAction SilentlyContinue
if (-not $T3LocalUser -or "$($T3LocalUser.PrincipalSource)" -ne 'Local') {
  throw "Signing in by itself needs a local Windows account, and $env:USERNAME is a Microsoft, work or domain account. Create a local administrator account for agents (Settings > Accounts > Other users), sign in as it, and run this again. Nothing was changed."
}
$T3Password = $null
for ($T3Try = 1; $T3Try -le 3 -and $null -eq $T3Password; $T3Try++) {
  $T3Secure = Read-Host -AsSecureString "Windows password for $env:USERNAME (kept encrypted by Windows, so this machine signs itself in after every restart)"
  $T3Bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($T3Secure)
  try { $T3Plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($T3Bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($T3Bstr) }
  if ([T3DevBoxLogon]::Check($env:USERNAME, $T3Plain)) { $T3Password = $T3Plain } else { Write-Warning 'That password does not sign in to this account. Try again.' }
  $T3Plain = $null
}
if ($null -eq $T3Password) { throw 'The password did not work three times. Nothing was changed.' }
`;

// After the agent is installed: sign in by itself, approve UAC without a
// prompt, and never sleep, hibernate or lock.
const WINDOWS_DEDICATED_APPLY = String.raw`[T3DevBoxLogon]::Store('DefaultPassword', $T3Password)
$T3Password = $null
Set-ItemProperty -LiteralPath $T3Winlogon -Name AutoAdminLogon -Value '1' -Type String
Set-ItemProperty -LiteralPath $T3Winlogon -Name DefaultUserName -Value $env:USERNAME -Type String
Set-ItemProperty -LiteralPath $T3Winlogon -Name DefaultDomainName -Value $env:COMPUTERNAME -Type String
# A plain-text password or a sign-in count left by another tool would win over ours.
foreach ($T3Name in 'DefaultPassword', 'AutoLogonCount') { Remove-ItemProperty -LiteralPath $T3Winlogon -Name $T3Name -ErrorAction SilentlyContinue }

# Remember the UAC setting this replaces, once, so a personal re-install can put it back.
if (-not (Test-Path -LiteralPath $T3UnattendedMarker)) {
  $T3Previous = (Get-ItemProperty -LiteralPath $T3UacPolicy -Name ConsentPromptBehaviorAdmin -ErrorAction SilentlyContinue).ConsentPromptBehaviorAdmin
  @{ consentPromptBehaviorAdmin = $T3Previous } | ConvertTo-Json | Set-Content -LiteralPath $T3UnattendedMarker -Encoding UTF8
}
# UAC stays on, but administrators are elevated without a prompt to click.
Set-ItemProperty -LiteralPath $T3UacPolicy -Name ConsentPromptBehaviorAdmin -Value 0 -Type DWord
Remove-ItemProperty -LiteralPath $T3UacPolicy -Name InactivityTimeoutSecs -ErrorAction SilentlyContinue

foreach ($T3Setting in 'standby-timeout-ac', 'standby-timeout-dc', 'hibernate-timeout-ac', 'hibernate-timeout-dc', 'monitor-timeout-ac', 'monitor-timeout-dc') {
  powercfg /change $T3Setting 0 | Out-Null
}
powercfg /hibernate off 2>$null | Out-Null
powercfg /setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0 2>$null | Out-Null
powercfg /setdcvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0 2>$null | Out-Null
powercfg /setactive SCHEME_CURRENT 2>$null | Out-Null
Set-ItemProperty -LiteralPath 'HKCU:\Control Panel\Desktop' -Name ScreenSaveActive -Value '0'
Set-ItemProperty -LiteralPath 'HKCU:\Control Panel\Desktop' -Name ScreenSaverIsSecure -Value '0'
# No "finish setting up your device" screens over the desktop after updates.
$T3Engagement = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement'
New-Item -Path $T3Engagement -Force | Out-Null
Set-ItemProperty -LiteralPath $T3Engagement -Name ScoobeSystemSettingEnabled -Value 0 -Type DWord

Write-Host "Dedicated agent machine: $env:USERNAME signs in by itself after restarts, UAC approves without a prompt, sleep and the lock screen are off, and the agent runs as administrator." -ForegroundColor Green
Write-Host 'Use the VM console, not Remote Desktop: disconnecting Remote Desktop locks the session until the next restart.' -ForegroundColor Yellow
`;

// A machine changed back to personal undoes the dedicated sign-in and UAC
// settings it was given (sleep settings are left as they are).
const WINDOWS_PERSONAL_UNDO = String.raw`if (Test-Path -LiteralPath $T3UnattendedMarker) {
  if ($T3IsAdmin) {
    $T3Saved = Get-Content -LiteralPath $T3UnattendedMarker -Raw | ConvertFrom-Json
    [T3DevBoxLogon]::Store('DefaultPassword', $null)
    Set-ItemProperty -LiteralPath $T3Winlogon -Name AutoAdminLogon -Value '0' -Type String
    $T3Value = if ($null -ne $T3Saved.consentPromptBehaviorAdmin) { [int]$T3Saved.consentPromptBehaviorAdmin } else { 5 }
    Set-ItemProperty -LiteralPath $T3UacPolicy -Name ConsentPromptBehaviorAdmin -Value $T3Value -Type DWord
    Remove-Item -LiteralPath $T3UnattendedMarker -Force
    Write-Host 'Turned off the automatic sign-in and prompt-free UAC from the earlier dedicated setup.' -ForegroundColor Green
  } else {
    Write-Warning 'This machine was set up as a dedicated agent machine. Run this again as Administrator to turn off its automatic sign-in and prompt-free UAC.'
  }
}
`;

export function generateWindowsInstaller(machine) {
  const port = Number(machine.port || 3847);
  const token = String(machine.token);
  const agentB64 = Buffer.from(windowsAgentPs1(), 'utf8').toString('base64');
  const dedicated = machine.kind === 'dedicated';
  const script = `# T3 Code Remote Dev Box Installer for Windows
# Machine: ${machine.name} (${machine.id})
# Type: ${dedicated ? 'dedicated agent machine (signs in by itself, no UAC prompts, never sleeps)' : 'personal computer'}
# Run in PowerShell on the target Windows desktop (Administrator ${dedicated ? 'required' : 'recommended for Firewall + URLACL'}).
$ErrorActionPreference = 'Stop'

${WINDOWS_LOGON_TYPE}${dedicated ? WINDOWS_DEDICATED_CHECKS : ''}
$InstallDir = Join-Path $env:LOCALAPPDATA 'T3DevBox'
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

$AgentPath = Join-Path $InstallDir 'agent.ps1'
$WatchdogPath = Join-Path $InstallDir 'watchdog.ps1'
$ConfigPath = Join-Path $InstallDir 'config.json'
$LogPath = Join-Path $InstallDir 'agent.log'

$agentBytes = [Convert]::FromBase64String('${agentB64}')
[System.IO.File]::WriteAllBytes($AgentPath, $agentBytes)

$configObj = @{
  id = '${escapePsSingle(machine.id)}'
  name = '${escapePsSingle(machine.name)}'
  port = ${port}
  token = '${escapePsSingle(token)}'
}
$configObj | ConvertTo-Json | Set-Content -LiteralPath $ConfigPath -Encoding UTF8

# Restrict config.json permissions to the current user only.
icacls $ConfigPath /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null

@'
param([string]$AgentPath, [string]$ConfigPath, [string]$LogPath)
while ($true) {
  try {
    & powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $AgentPath -ConfigPath $ConfigPath *>> $LogPath
  } catch {
    "$(Get-Date -Format o) Agent crashed: $_" | Add-Content -LiteralPath $LogPath
  }
  Start-Sleep -Seconds 3
}
'@ | Set-Content -LiteralPath $WatchdogPath -Encoding UTF8

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {
  $userAccount = "$env:USERDOMAIN\\$env:USERNAME"
  netsh http delete urlacl url="http://+:${port}/" 2>$null | Out-Null
  netsh http add urlacl url="http://+:${port}/" user="$userAccount" | Out-Null
  $ruleName = 'T3 DevBox Agent (${port})'
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort ${port} -Action Allow | Out-Null
  }
} else {
  Write-Warning "Not running as Administrator: skipping Windows Firewall & URLACL setup. Re-run elevated if remote LAN/Tailscale hosts cannot reach port ${port}."
}

# Register an interactive Scheduled Task so the agent runs in desktop Session 1,
# auto-starts after reboot/logon, and recovers automatically from crashes.
$taskName = 'T3DevBoxAgent'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \`"$WatchdogPath\`" -AgentPath \`"$AgentPath\`" -ConfigPath \`"$ConfigPath\`" -LogPath \`"$LogPath\`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType Interactive -RunLevel ${dedicated ? 'Highest' : 'Limited'}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0) -MultipleInstances IgnoreNew

try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch {}
# An agent from an earlier install still holds the port; stop it so the new one can start.
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($InstallDir) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

# Verify local health endpoint
$ok = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:${port}/health" -Headers @{ Authorization = 'Bearer ${escapePsSingle(token)}' } -TimeoutSec 3
    if ($resp.ok) {
      Write-Host "T3 DevBox Agent is online! Screen: $($resp.screen.width)x$($resp.screen.height), Capabilities: $($resp.capabilities -join ', ')" -ForegroundColor Green
      $ok = $true
      break
    }
  } catch {}
}
if (-not $ok) {
  Write-Warning "Agent task started, but http://127.0.0.1:${port}/health did not answer yet. Check $LogPath."
}

${dedicated ? WINDOWS_DEDICATED_APPLY : WINDOWS_PERSONAL_UNDO}`;

  const compressed = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const oneLiner =
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$ms=New-Object IO.MemoryStream(,[Convert]::FromBase64String('${compressed}'));` +
    `$sr=New-Object IO.StreamReader(New-Object IO.Compression.GzipStream($ms,[IO.Compression.CompressionMode]::Decompress));` +
    `$s=$sr.ReadToEnd();$sr.Close();Invoke-Expression $s"`;

  return {
    os: 'windows',
    filename: `install-t3-devbox-${machine.id}.ps1`,
    shell: 'PowerShell (Run as Administrator on the Windows VM)',
    oneLiner,
    script,
  };
}

export function generateLinuxInstaller(machine) {
  const port = Number(machine.port || 3847);
  const token = String(machine.token);
  const agentB64 = Buffer.from(unixAgentPy(), 'utf8').toString('base64');
  const script = `#!/usr/bin/env bash
# T3 Code Remote Dev Box Installer for Linux
# Machine: ${machine.name} (${machine.id})
set -euo pipefail

INSTALL_DIR="\${HOME}/.local/share/t3-devbox"
mkdir -p "$INSTALL_DIR"
chmod 700 "$INSTALL_DIR"

printf '%s' ${escapeShSingle(agentB64)} | base64 -d > "$INSTALL_DIR/agent.py"
chmod 700 "$INSTALL_DIR/agent.py"

umask 077
cat > "$INSTALL_DIR/config.json" <<'JSON'
{
  "id": ${JSON.stringify(machine.id)},
  "name": ${JSON.stringify(machine.name)},
  "port": ${port},
  "token": ${JSON.stringify(token)}
}
JSON
chmod 600 "$INSTALL_DIR/config.json"

PYTHON_BIN="$(command -v python3)"
if [ -z "$PYTHON_BIN" ]; then
  echo "python3 is required to run the T3 DevBox agent." >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  mkdir -p "\${HOME}/.config/systemd/user"
  cat > "\${HOME}/.config/systemd/user/t3-devbox.service" <<UNIT
[Unit]
Description=T3 Code Remote Dev Box Agent (${machine.id})
After=network-online.target

[Service]
Type=simple
ExecStart=${'${PYTHON_BIN}'} ${'${INSTALL_DIR}'}/agent.py ${'${INSTALL_DIR}'}/config.json
Restart=always
RestartSec=3
Environment=DISPLAY=\${DISPLAY:-:0}

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now t3-devbox.service
  command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$USER" 2>/dev/null || true
else
  nohup bash -c 'while true; do "'"$PYTHON_BIN"'" "'"$INSTALL_DIR"'/agent.py" "'"$INSTALL_DIR"'/config.json" >> "'"$INSTALL_DIR"'/agent.log" 2>&1; sleep 3; done' >/dev/null 2>&1 &
fi

for _ in $(seq 1 10); do
  if curl -fsS -H "Authorization: Bearer ${token}" "http://127.0.0.1:${port}/health"; then
    printf '\\nT3 DevBox Agent is online on port ${port}.\\n'
    exit 0
  fi
  sleep 1
done
echo "Agent started; verify http://127.0.0.1:${port}/health." >&2
`;

  const compressed = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const oneLiner = `printf '%s' '${compressed}' | base64 -d | gunzip | bash`;

  return {
    os: 'linux',
    filename: `install-t3-devbox-${machine.id}.sh`,
    shell: 'bash on the Linux machine',
    oneLiner,
    script,
  };
}

export function generateMacosInstaller(machine) {
  const port = Number(machine.port || 3847);
  const token = String(machine.token);
  const agentB64 = Buffer.from(unixAgentPy(), 'utf8').toString('base64');
  const script = `#!/usr/bin/env bash
# T3 Code Remote Dev Box Installer for macOS
# Machine: ${machine.name} (${machine.id})
set -euo pipefail

INSTALL_DIR="\${HOME}/Library/Application Support/T3DevBox"
PLIST="\${HOME}/Library/LaunchAgents/com.t3code.devbox.plist"
mkdir -p "$INSTALL_DIR" "\${HOME}/Library/LaunchAgents"
chmod 700 "$INSTALL_DIR"

printf '%s' ${escapeShSingle(agentB64)} | base64 -d > "$INSTALL_DIR/agent.py"
chmod 700 "$INSTALL_DIR/agent.py"

umask 077
cat > "$INSTALL_DIR/config.json" <<'JSON'
{
  "id": ${JSON.stringify(machine.id)},
  "name": ${JSON.stringify(machine.name)},
  "port": ${port},
  "token": ${JSON.stringify(token)}
}
JSON
chmod 600 "$INSTALL_DIR/config.json"

PYTHON_BIN="$(command -v python3)"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.t3code.devbox</string>
  <key>ProgramArguments</key>
  <array>
    <string>\${PYTHON_BIN}</string>
    <string>\${INSTALL_DIR}/agent.py</string>
    <string>\${INSTALL_DIR}/config.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>\${INSTALL_DIR}/agent.log</string>
  <key>StandardErrorPath</key><string>\${INSTALL_DIR}/agent.log</string>
</dict>
</plist>
PLIST

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load -w "$PLIST"

for _ in $(seq 1 10); do
  if curl -fsS -H "Authorization: Bearer ${token}" "http://127.0.0.1:${port}/health"; then
    printf '\\nT3 DevBox Agent is online on port ${port}.\\n'
    echo "Grant Screen Recording & Accessibility permissions to Terminal/python3 in System Settings -> Privacy & Security if GUI capture/input is needed."
    exit 0
  fi
  sleep 1
done
echo "Agent loaded; verify http://127.0.0.1:${port}/health." >&2
`;

  const compressed = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const oneLiner = `printf '%s' '${compressed}' | base64 -d | gunzip | bash`;

  return {
    os: 'macos',
    filename: `install-t3-devbox-${machine.id}.sh`,
    shell: 'zsh/bash on the Mac',
    oneLiner,
    script,
  };
}

export function generateInstaller(machine) {
  if (machine.os === 'windows') return generateWindowsInstaller(machine);
  if (machine.os === 'macos') return generateMacosInstaller(machine);
  return generateLinuxInstaller(machine);
}
