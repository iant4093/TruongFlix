# Windows PowerShell 5.1. Run from an extracted server package.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('Start','Install','Remove')][string]$Action,
    [string]$FromSettings
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$name = 'TruongFlixServer'
$label = 'TruongFlix Server'
$bundle = Join-Path $PSScriptRoot 'runtime'
$machine = $Action -ne 'Start'
$state = if ($machine) { Join-Path $env:ProgramData $label } else { Join-Path $env:LOCALAPPDATA $label }
$settings = Join-Path $state 'settings.json'
$data = Join-Path $state 'data'

function Read-Digits([string]$Message, [int]$Length) {
    do {
        $secret = Read-Host $Message -AsSecureString
        $value = [Net.NetworkCredential]::new('', $secret).Password
        $secret.Dispose()
    } until ($value -cmatch ('^[0-9]{' + $Length + '}$'))
    return $value
}

function Initialize-Settings {
    if (Test-Path -LiteralPath $settings) {
        if ($FromSettings) { throw "Settings already exist at $settings. Edit those to change this installation." }
        return
    }
    if ($FromSettings) {
        $options = Get-Content -LiteralPath $FromSettings -Raw -Encoding UTF8 | ConvertFrom-Json
    } else {
        Write-Host "First launch. Settings will be saved in $settings"
        do {
            $media = (Read-Host 'Full path to your media folder').Trim().Trim('"')
        } until ($media -and [IO.Path]::IsPathRooted($media) -and [IO.Directory]::Exists($media))
        do {
            $address = (Read-Host 'Type auto for the home network, a fixed private IPv4 address, or Enter for this computer only').Trim()
            if (!$address) { $address = '127.0.0.1' }
        } until ($address -eq 'auto' -or $address -eq '127.0.0.1' -or ($address -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' -and [ipaddress]::TryParse($address, [ref]$null)))
        $options = [pscustomobject]@{
            TF_MEDIA = [IO.Path]::GetFullPath($media)
            TF_HOST = $address
            TF_PORT = 8732
            TF_CODE = Read-Digits 'Choose a six-digit server code' 6
            TF_ADMIN_PIN = Read-Digits 'Choose a four-digit owner PIN' 4
        }
    }
    if (!$options.TF_MEDIA -or ![IO.Directory]::Exists($options.TF_MEDIA) -or $options.TF_CODE -cnotmatch '^[0-9]{6}$') {
        throw 'Choose an accessible media folder and a six-digit server code.'
    }
    # Never change ACLs on a supplied media, archive or data folder.
    if (!$options.PSObject.Properties['TF_DATA']) { $options | Add-Member NoteProperty TF_DATA $data }
    $json = $options | ConvertTo-Json -Depth 32
    $temp = Join-Path $state ([guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $json, [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temp, $settings)
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
    }
}

function Show-Address {
    $config = Get-Content -LiteralPath $settings -Raw -Encoding UTF8 | ConvertFrom-Json
    $address = if ($config.PSObject.Properties['TF_HOST']) { $config.TF_HOST } else { '127.0.0.1' }
    $port = if ($config.PSObject.Properties['TF_PORT']) { $config.TF_PORT } else { 8732 }
    Write-Host "Settings: $settings"
    if ($address -eq 'auto') {
        Write-Host 'Home network address follows this computer. Look for it in nearby servers.'
        $address = '127.0.0.1'
    }
    Write-Host ('Web player: http://{0}:{1}/' -f $address, $port)
}

function Import-FirstLibrary {
    # Offer the same preview before either launcher creates its database.
    # Scripted installs and existing libraries must never wait for input.
    if ($FromSettings -or (Test-Path -LiteralPath (Join-Path $data 'server.sqlite'))) { return }
    $config = Get-Content -LiteralPath $settings -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!$config.PSObject.Properties['TF_DATA'] -or $config.TF_DATA -ne $data) { return }
    $backup = ([string](Read-Host 'Path to a desktop backup, or Enter for a new library')).Trim().Trim('"')
    if (!$backup) { return }
    $server = Join-Path $bundle 'truongflix-server.exe'
    & $server --config $settings --import-desktop $backup --dry-run
    if ($LASTEXITCODE -ne 0) { throw 'Could not preview the backup. Check the media folder and try again.' }
    if ((Read-Host "Import into ${data}? [y/N]") -ne 'y') {
        throw 'Import cancelled. Run the command again to choose a backup or start fresh.'
    }
    & $server --config $settings --import-desktop $backup
    if ($LASTEXITCODE -ne 0) { throw 'Import failed. Check the backup and data folder.' }
}

if (!$machine) {
    [void][IO.Directory]::CreateDirectory($state)
    Initialize-Settings
    Import-FirstLibrary
    Show-Address
    Write-Host 'Keep this window open while using the server. Press Ctrl+C to stop.'
    & (Join-Path $bundle 'truongflix-server.exe') --config $settings
    if ($LASTEXITCODE -ne 0) { throw 'Server startup failed. Check the settings file, folder permissions and port.' }
    return
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Right-click the service command and choose Run as administrator.'
}
if (![Environment]::Is64BitProcess) { throw 'Run the service command from 64-bit Windows PowerShell.' }
$program = Join-Path $env:ProgramFiles $label
$runtime = Join-Path $program 'runtime'
$exe = Join-Path $runtime 'truongflix-server.exe'
$command = '"{0}" --service --config "{1}"' -f $exe, $settings
$installed = Get-CimInstance Win32_Service -Filter "Name='$name'"
if ($installed -and ($installed.PathName -ne $command -or $installed.StartName -ne 'NT AUTHORITY\LocalService')) {
    throw "A different service named $name already exists. Its installation has been left in place."
}

function Invoke-ServiceManager([string]$Arguments) {
    # Use a single Windows command line so both PowerShell 5 and 7 preserve
    # the literal quotes around the executable and settings paths in ImagePath.
    $info = [Diagnostics.ProcessStartInfo]::new("$env:SystemRoot\System32\sc.exe", $Arguments)
    $info.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($info)
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "Service management failed with code $($process.ExitCode)." }
}

function Stop-ServerService {
    $service = Get-Service -Name $name
    if ($service.Status -eq 'Stopped') { return }
    $serviceProcess = (Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId
    $instance = if ($serviceProcess) { Get-Process -Id $serviceProcess -ErrorAction SilentlyContinue }
    $service.Stop()
    $service.WaitForStatus('Stopped', [timespan]::FromMinutes(2))
    # SCM can acknowledge Stop before the executable has been released.
    if ($instance -and !$instance.WaitForExit(15000)) { throw 'The server is still closing. Try again when it stops.' }
}

function Start-ServerService {
    $service = Get-Service -Name $name
    $service.Start()
    # A new library may need a long initial scan. The server reports progress to SCM.
    while ($true) {
        $service.Refresh()
        if ($service.Status -eq 'Running') { return }
        if ($service.Status -ne 'StartPending') { throw 'Startup failed. Check the server settings, port and service access to the media folder.' }
        Start-Sleep -Milliseconds 500
    }
}

# Windows PowerShell launched from a newer shell can inherit incompatible
# versions of the Security module. Use the filesystem APIs in each runtime.
function Set-DirectoryPermissions([string]$Path, [Security.AccessControl.DirectorySecurity]$Rules) {
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        [IO.Directory]::SetAccessControl($Path, $Rules)
    } else {
        [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Path), $Rules)
    }
}

function Assert-ManagedDirectory([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    $directory = Get-Item -LiteralPath $Path -Force
    $ownership = [Security.AccessControl.DirectorySecurity]::new($Path, 'Owner')
    $owner = $ownership.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $owner -notin @('S-1-5-18','S-1-5-32-544',[Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) {
        throw "Choose a clean installation. Unexpected owner or link at $Path."
    }
}

# Record the exact installed tree before starting the service. A runtime
# from an older release without a receipt is kept for review as well.
$receipt = '.truongflix-runtime'
function Get-RuntimeInventory([string]$Folder) {
    $queue = [Collections.Generic.Stack[string]]::new()
    $queue.Push($Folder)
    $rows = [Collections.Generic.List[string]]::new()
    while ($queue.Count) {
        foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($queue.Pop())) {
            $attributes = [IO.File]::GetAttributes($path)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected link at $path" }
            $relative = $path.Substring($Folder.Length + 1)
            if ($attributes -band [IO.FileAttributes]::Directory) {
                $queue.Push($path)
                $rows.Add("Directory $relative")
            } elseif ($relative -ne $receipt) {
                # A parent PowerShell 7 session can leave Windows PowerShell 5
                # unable to load Get-FileHash. Both include the .NET reader.
                $sha = [Security.Cryptography.SHA256]::Create()
                try {
                    $inputFile = [IO.File]::OpenRead($path)
                    try {
                        $hash = [BitConverter]::ToString($sha.ComputeHash($inputFile))
                        $rows.Add("$hash $relative")
                    } finally { $inputFile.Dispose() }
                } finally { $sha.Dispose() }
            }
        }
    }
    $rows.Sort([StringComparer]::Ordinal)
    return [string]::Join([Environment]::NewLine, $rows)
}

function Retire-Runtime([string]$Folder) {
    $file = Join-Path $Folder $receipt
    $owned = $false
    if ([IO.File]::Exists($file)) {
        try {
            $owned = (Get-RuntimeInventory $Folder) -ceq [IO.File]::ReadAllText($file)
        } catch {
            Write-Warning 'Could not verify all service files.'
        }
    }
    if ($owned) {
        Remove-Item -LiteralPath $Folder -Force -Recurse
    } else {
        $saved = Join-Path $program ('Previous runtime ' + [guid]::NewGuid().ToString('N'))
        [IO.Directory]::Move($Folder, $saved)
        Write-Host "The previous files could not all be verified. Review them at $saved"
    }
}

Assert-ManagedDirectory $program
Assert-ManagedDirectory $runtime
if ($Action -eq 'Remove') {
    if ($installed) {
        Stop-ServerService
        Invoke-ServiceManager "delete $name"
    }
    # A stopped service can have a missing EXE. Also recover runtimes left by
    # older removals, but never claim an unrelated directory based on its name.
    if ((Test-Path -LiteralPath $runtime -PathType Container) -and
        ($installed -or (Test-Path -LiteralPath (Join-Path $runtime $receipt) -PathType Leaf))) {
        Retire-Runtime $runtime
    }
    Write-Host "Service removed. Media and server data have been kept. Settings: $settings"
    return
}

# Limit machine settings to administrators, SYSTEM and this service's SID.
# Only the separate data folder grants the service write permission.
function Initialize-ServiceState {
    Assert-ManagedDirectory $state
    [void][IO.Directory]::CreateDirectory($state)
    $sid = [Security.Principal.NTAccount]::new("NT SERVICE\$name").Translate([Security.Principal.SecurityIdentifier])
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @('S-1-5-18','S-1-5-32-544')) {
        $admin = [Security.Principal.SecurityIdentifier]::new($id)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($admin, 'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    Set-DirectoryPermissions $state $acl
    Assert-ManagedDirectory $data
    [void][IO.Directory]::CreateDirectory($data)
    $access = [Security.AccessControl.DirectorySecurity]::new($data, 'Access')
    $access.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'Modify','ContainerInherit,ObjectInherit','None','Allow'))
    Set-DirectoryPermissions $data $access
    Initialize-Settings
}

# Stage before stopping the running server. Keep the previous runtime until
# the new listener is ready, so failed updates can restart the previous copy.
if (!$installed -and (Test-Path -LiteralPath $runtime)) { throw "An existing folder is in the way: $runtime" }
[void][IO.Directory]::CreateDirectory($program)
$stage = Join-Path $program ([guid]::NewGuid().ToString('N'))
$previous = Join-Path $program ([guid]::NewGuid().ToString('N'))
$created = $false
$replaced = $false
try {
    Copy-Item -LiteralPath $bundle -Destination $stage -Recurse -Force
    foreach ($file in @('truongflix-server.exe','dist\remote.html','ffmpeg\ffmpeg.exe','ffmpeg\ffprobe.exe','trailers\deno.exe','trailers\yt-dlp.exe')) {
        if (!(Test-Path -LiteralPath (Join-Path $stage $file) -PathType Leaf)) { throw "Incomplete package. Missing $file." }
    }
    [IO.File]::WriteAllText((Join-Path $stage $receipt), (Get-RuntimeInventory $stage))
    if (!$installed) {
        $quoted = $command.Replace('"','\"')
        Invoke-ServiceManager ('create {0} binPath= "{1}" start= demand obj= "NT AUTHORITY\LocalService" DisplayName= "{2}"' -f $name, $quoted, $label)
        $created = $true
        Invoke-ServiceManager "sidtype $name unrestricted"
    }
    Initialize-ServiceState
    if (!$installed) { Import-FirstLibrary }
    if ($installed) {
        Stop-ServerService
        [IO.Directory]::Move($runtime, $previous)
    }
    [IO.Directory]::Move($stage, $runtime)
    $replaced = $true
    Start-ServerService
    if ($created) { Invoke-ServiceManager "config $name start= delayed-auto" }
} catch {
    if ($replaced) {
        Stop-ServerService
        [IO.Directory]::Move($runtime, $stage)
    }
    if (Test-Path -LiteralPath $previous) {
        [IO.Directory]::Move($previous, $runtime)
        Start-ServerService
    }
    if ($created) { Invoke-ServiceManager "delete $name" }
    throw
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
if (Test-Path -LiteralPath $previous) { Retire-Runtime $previous }
Write-Host 'TruongFlix Server is running and will start with Windows.'
Show-Address
