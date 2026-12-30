# Exercise the real launcher with a synthetic child process. No WinForms, network,
# installed data directory, browser, clipboard or service is needed.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'lumina-tray.ps1'
$tokens = $errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($launcher, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
. $launcher

function Assert-Tray($Condition, $Reason) {
  if (-not $Condition) { throw $Reason }
}

function Read-TrayMessage($Child) {
  $line = $Child.StandardOutput.ReadLineAsync()
  if (-not $line.Wait(5000) -or -not $line.Result) { throw 'No response from test supervisor' }
  return (ConvertFrom-Json -InputObject $line.Result)
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ("lumina tray " + [Guid]::NewGuid())
$oldPort = $env:PORT
$oldDir = $env:LUMINA_DATA_DIR
$child = $null
try {
  $scripts = New-Item -ItemType Directory -Path (Join-Path $fixture 'scripts') -Force
  $source = @'
import readline from 'node:readline';
import {spawn} from 'node:child_process';
const send = data => console.log(JSON.stringify(data));
send({type:'state', status:'running', openUrl:'https://example.invalid:18443/gallery',
      port:process.env.PORT, dir:process.env.LUMINA_DATA_DIR, flags:process.argv.slice(2)});
const input = readline.createInterface({input:process.stdin});
input.on('line', line => {
  const {action} = JSON.parse(line.trim());
  if (action === 'fixtureTree') {
    const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {stdio:'ignore'});
    send({pid:worker.pid});
    return;
  }
  if (action === 'quit') process.exit(0);
  send({action});
});
input.on('close', () => process.exit(12));
'@
  [IO.File]::WriteAllText((Join-Path $scripts.FullName 'start.mjs'), $source)
  $env:PORT = '18443'
  $env:LUMINA_DATA_DIR = Join-Path $fixture '相册 data & spaces'
  $openItem = [pscustomobject]@{ Enabled = $false; Text = '' }
  $copyItem = [pscustomobject]@{ Enabled = $false }
  $restartItem = [pscustomobject]@{ Enabled = $false }
  $updateItem = [pscustomobject]@{ Enabled = $false }
  $tray = [pscustomobject]@{ Text = '' }
  foreach ($options in @(@{}, @{ Port = 0; DataDir = (Join-Path $fixture 'override directory') })) {
    $child = Start-LuminaServer $fixture $options
    $state = Read-TrayMessage $child
    $expectedDir = if ($options.Count) { $options.DataDir } else { $env:LUMINA_DATA_DIR }
    $expectedPort = if ($options.Count) { '0' } else { $env:PORT }
    Assert-Tray ($state.dir -eq $expectedDir -and $state.port -eq $expectedPort) 'Port or directory was replaced'
    Assert-Tray (($state.flags -join ' ') -eq '--managed-by-tray --no-open --no-tray') 'Wrong supervisor arguments'
    Update-TrayStatus $state
    Assert-Tray ($openItem.Text.Contains($state.openUrl) -and $copyItem.Enabled -and $updateItem.Enabled) 'HTTPS URL or menu mismatch'
    foreach ($action in 'open','copyUrl','openDataDir','updates','restart') {
      Send-LuminaAction $child $action
      $reply = Read-TrayMessage $child
      Assert-Tray ($reply.action -eq $action) "Failed to deliver $action"
    }
    Update-TrayStatus @{ type = 'state'; status = 'restarting'; openUrl = $null }
    Assert-Tray (-not ($openItem.Enabled -or $copyItem.Enabled -or $restartItem.Enabled -or $updateItem.Enabled)) 'Stale runtime URL'
    Request-LuminaStop $child
    Assert-Tray ($child.WaitForExit(5000) -and $child.ExitCode -eq 0) 'Graceful shutdown failed'
    Stop-LuminaTree $child
    $child.Dispose()
    $child = $null
  }
  if ($env:OS -eq 'Windows_NT') {
    # Exercise taskkill only on this fixture's supervisor and short-lived worker.
    $child = Start-LuminaServer $fixture @{}
    $null = Read-TrayMessage $child
    $child.StandardInput.WriteLine('{"action":"fixtureTree"}')
    $child.StandardInput.Flush()
    $worker = [Diagnostics.Process]::GetProcessById((Read-TrayMessage $child).pid)
    try {
      Stop-LuminaTree $child
      Assert-Tray ($child.HasExited -and $worker.WaitForExit(5000)) 'Fallback left a worker running'
    } finally { $worker.Dispose() }
    $child.Dispose()
    $child = $null
  }
  Write-Output "PASS PowerShell $($PSVersionTable.PSVersion) tray parser, HTTPS, environment, action routing and shutdown"
} finally {
  $env:PORT = $oldPort
  $env:LUMINA_DATA_DIR = $oldDir
  if ($null -ne $child) {
    Request-LuminaStop $child
    if (-not $child.WaitForExit(5000)) { $child.Kill() }
    $child.Dispose()
  }
  if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
