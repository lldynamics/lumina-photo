import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function assertPrivateWindowsDataDirectory(directory) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const checkDirectory = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($current, 'S-1-5-18', 'S-1-5-32-544')
    function Assert-PrivateItem($item) {
      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 1 }
      $acl = Get-Acl -LiteralPath $item.FullName
      $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
      if ($null -eq $raw.DiscretionaryAcl -or $trusted -notcontains $acl.GetOwner($sid).Value) { exit 1 }
      foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        $identity = $rule.IdentityReference.Value
        if ($trusted -contains $identity) { continue }
        if ($identity -eq 'S-1-3-0' -and ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
        exit 1
      }
    }
    $root = $env:LUMINA_PRIVATE_WINDOWS_DIRECTORY
    Assert-PrivateItem (Get-Item -LiteralPath $root -Force)
    function Assert-PrivateBackups($directory) {
      foreach ($child in (Get-ChildItem -LiteralPath $directory.FullName -Force)) {
        Assert-PrivateItem $child
        # Never descend through a junction, even in backups/db-snapshots.
        if ($child.PSIsContainer) { Assert-PrivateBackups $child }
      }
    }
    $entries = @('lumina.db','lumina.db-wal','lumina.db-shm','lumina.db-journal','.admin_secret','.share_secret','.owner-access',
      '.supervisor-lock.sqlite','.supervisor-lock.sqlite-journal','.supervisor-lock.sqlite-wal','.supervisor-lock.sqlite-shm',
      'tray-runtime.json','.process-lock.sqlite','.process-lock.sqlite-wal','.process-lock.sqlite-shm',
      '.process-lock.sqlite-journal','backups','tmp','logs','logs/server.log','logs/server.log.1','thumbs','thumbs/sm','thumbs/lg','thumbs/faces','thumbs/video-previews','ai-models')
    foreach ($relative in $entries) {
      try { $item = Get-Item -LiteralPath (Join-Path $root $relative) -Force }
      catch [System.Management.Automation.ItemNotFoundException] { continue }
      Assert-PrivateItem $item
      if ($relative -eq 'backups') {
        Assert-PrivateBackups $item
      }
    }
  `;
  try {
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', checkDirectory], {
      env: { ...process.env, LUMINA_PRIVATE_WINDOWS_DIRECTORY: directory },
      windowsHide: true, stdio: 'ignore', timeout: 10_000,
    });
  } catch (error) {
    throw new Error('Windows 数据目录的访问权限无法确认。请使用当前用户的私有 NTFS 目录，或检查 LUMINA_DATA_DIR 的访问控制列表。', { cause: error });
  }
}
