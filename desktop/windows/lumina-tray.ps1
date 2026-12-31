<#
.SYNOPSIS
  Lumina Photo Windows notification-area launcher for Windows PowerShell 5.1.
.DESCRIPTION
  Use the same JSON-lines supervisor as the other desktop launchers for runtime
  addresses, opening folders, updates, restart and graceful shutdown.
#>
[CmdletBinding()]
param(
  [ValidateRange(0, 65535)][int]$Port,
  [ValidateNotNullOrEmpty()][string]$DataDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Start-LuminaServer {
  param([string]$Root, [System.Collections.IDictionary]$Overrides)
  $entry = Join-Path $Root "scripts/start.mjs"
  if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "Cannot locate $entry" }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "node"
  $psi.Arguments = '"{0}" --managed-by-tray --no-open --no-tray' -f $entry
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  # Leave inherited values and the supervisor's defaults alone unless explicitly overridden.
  if ($Overrides.ContainsKey("Port")) { $psi.EnvironmentVariables["PORT"] = [string]$Overrides["Port"] }
  if ($Overrides.ContainsKey("DataDir")) { $psi.EnvironmentVariables["LUMINA_DATA_DIR"] = $Overrides["DataDir"] }
  return [System.Diagnostics.Process]::Start($psi)
}

function Send-LuminaAction {
  param($Server, [ValidateSet('open','copyUrl','openDataDir','updates','restart','quit')][string]$Action)
  if ($Server.HasExited) { throw "Lumina supervisor is no longer running." }
  $Server.StandardInput.WriteLine((ConvertTo-Json -Compress -InputObject @{ action = $Action }))
  $Server.StandardInput.Flush()
}

function Request-LuminaStop {
  param($Server)
  if ($Server.HasExited) { return }
  try { Send-LuminaAction $Server quit }
  catch { Write-Warning "Could not send quit to Lumina. Closing the control pipe. $_" }
  # EOF also triggers a graceful stop, even when a write races a supervisor exit.
  try { $Server.StandardInput.Close() }
  catch { Write-Warning "Could not close the Lumina control pipe. $_" }
}

function Stop-LuminaTree {
  param($Server)
  if ($Server.HasExited) { return }
  $taskkill = Join-Path ([Environment]::SystemDirectory) "taskkill.exe"
  & $taskkill /PID $Server.Id /T /F | Out-Null
  if (-not $Server.WaitForExit(5000)) { throw "Failed to stop Lumina (PID $($Server.Id))." }
}

function Invoke-TrayAction {
  param([string]$Action)
  try { Send-LuminaAction $server $Action }
  catch { [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, "Lumina Photo") | Out-Null }
}

function Update-TrayStatus {
  param($State)
  if ($State.type -eq 'alreadyRunning') {
    [System.Windows.Forms.MessageBox]::Show("相册服务已在启动或运行中。$($State.url)", "Lumina Photo") | Out-Null
    return
  }
  if ($State.type -ne 'state') { return }
  $ready = $State.status -eq 'running' -and -not [string]::IsNullOrEmpty($State.openUrl)
  $openItem.Enabled = $copyItem.Enabled = $updateItem.Enabled = $ready
  $restartItem.Enabled = $State.status -in @('running', 'error')
  $openItem.Text = if ($ready) { "打开 Lumina 相册 ($($State.openUrl))" } else { "打开 Lumina 相册" }
  $tray.Text = "Lumina Photo ($($State.status))"
}

# Allow the protocol tests to use the launcher functions without initializing WinForms.
if ($MyInvocation.InvocationName -eq '.') { return }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$tray = New-Object System.Windows.Forms.NotifyIcon
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$timer = New-Object System.Windows.Forms.Timer
$server = $null
$script:stopDeadline = $null

try {
  $tray.Text = "Lumina Photo"
  $iconPath = Join-Path $root "desktop/assets/app-icon.ico"
  try { $tray.Icon = New-Object System.Drawing.Icon($iconPath) }
  catch { $tray.Icon = [System.Drawing.SystemIcons]::Application }

  $openItem = $menu.Items.Add("打开 Lumina 相册")
  $openItem.Add_Click({ Invoke-TrayAction open })
  $copyItem = $menu.Items.Add("复制访问地址")
  $copyItem.Add_Click({ Invoke-TrayAction copyUrl })
  $dataItem = $menu.Items.Add("打开数据目录")
  $dataItem.Add_Click({ Invoke-TrayAction openDataDir })
  $updateItem = $menu.Items.Add("检查更新")
  $updateItem.Add_Click({ Invoke-TrayAction updates })
  $menu.Items.Add("-") | Out-Null
  $restartItem = $menu.Items.Add("重启相册服务")
  $restartItem.Add_Click({ Invoke-TrayAction restart })
  $quitItem = $menu.Items.Add("安全退出")
  $quitItem.Add_Click({
    $menu.Enabled = $false
    $tray.Text = "Lumina Photo (stopping)"
    $script:stopDeadline = [DateTime]::UtcNow.AddSeconds(75)
    Request-LuminaStop $server
  })
  $tray.ContextMenuStrip = $menu
  $tray.Add_DoubleClick({ if ($menu.Enabled -and $openItem.Enabled) { Invoke-TrayAction open } })
  Update-TrayStatus @{ type = 'state'; status = 'starting'; openUrl = $null }
  $server = Start-LuminaServer $root $PSBoundParameters
  $script:line = $server.StandardOutput.ReadLineAsync()
  $timer.Interval = 200
  $timer.Add_Tick({
    $timer.Stop()
    $exiting = $false
    try {
      # Drain stdout on the UI thread without blocking the message loop or using
      # a background PowerShell runspace for .NET process events.
      while ($null -ne $script:line -and $script:line.IsCompleted) {
        $message = $script:line.GetAwaiter().GetResult()
        if ($null -eq $message) { $script:line = $null; break }
        $script:line = $server.StandardOutput.ReadLineAsync()
        try { Update-TrayStatus (ConvertFrom-Json -InputObject $message) }
        catch { Write-Warning "Invalid Lumina state message. $_" }
      }
      if ($server.HasExited) {
        $exiting = $true
        if ($server.ExitCode -ne 0) {
          [System.Windows.Forms.MessageBox]::Show("相册服务已退出，退出码 $($server.ExitCode)。", "Lumina Photo") | Out-Null
        }
        [System.Windows.Forms.Application]::Exit()
      } elseif ($null -ne $script:stopDeadline -and [DateTime]::UtcNow -ge $script:stopDeadline) {
        $script:stopDeadline = $null
        try { Stop-LuminaTree $server }
        catch {
          $menu.Enabled = $true
          foreach ($item in $menu.Items) { $item.Enabled = $item -eq $quitItem }
          [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, "Lumina Photo") | Out-Null
        }
      }
    } finally {
      if (-not $exiting) { $timer.Start() }
    }
  })
  $tray.Visible = $true
  $timer.Start()
  [System.Windows.Forms.Application]::Run()
} finally {
  $timer.Dispose()
  $tray.Visible = $false
  $tray.Dispose()
  $menu.Dispose()
  if ($null -ne $server) {
    try {
      if (-not $server.HasExited) {
        Request-LuminaStop $server
        if (-not $server.WaitForExit(75000)) { Stop-LuminaTree $server }
      }
    } finally { $server.Dispose() }
  }
}
