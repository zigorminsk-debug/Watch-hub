<#
.SYNOPSIS
  Watch-Hub collector: выгрузка событий из журналов Windows в формат Watch-Hub (NDJSON).

.DESCRIPTION
  Открытый (не скрытый) инструмент администратора. Читает стандартные журналы Windows
  на корпоративных компьютерах и сохраняет события в файл .ndjson, который затем
  импортируется в Watch-Hub (раздел «Данные» → Импорт).

  Источники:
    * USB-накопители  — Microsoft-Windows-Partition/Diagnostic, событие 1006 (Windows 10+)
    * Печать          — Microsoft-Windows-PrintService/Operational, событие 307 (журнал нужно включить)
    * Доступ к файлам — Security 4663 (нужна политика аудита доступа к объектам + SACL на папки)
    * Входы в систему — Security 4624 (интерактивные/RDP), опционально

  Требования: PowerShell 5.1+, права администратора (для журнала Security),
  для удалённого сбора — включённый удалённый доступ к журналам (Event Log RPC / WinRM).

  ВАЖНО: применяйте только на корпоративных устройствах, по утверждённому локальному акту,
  с которым работники ознакомлены (см. docs/LEGAL.md).

.PARAMETER Days
  За сколько последних дней собирать события (по умолчанию 7).

.PARAMETER OutFile
  Путь к итоговому файлу .ndjson (по умолчанию .\watchhub-events-<компьютер>-<дата>.ndjson).

.PARAMETER ComputerName
  Список компьютеров для удалённого сбора (по умолчанию — локальный).

.PARAMETER IncludeLogons
  Добавить события входа в систему (4624).

.PARAMETER EnableAuditing
  Включить журнал PrintService/Operational и подкатегории аудита (File System, Removable Storage, Logon)
  на ЛОКАЛЬНОМ компьютере и выйти. В домене предпочтительнее настраивать через GPO.

.EXAMPLE
  .\Collect-WatchHubEvents.ps1 -Days 30
.EXAMPLE
  .\Collect-WatchHubEvents.ps1 -ComputerName PC-001,PC-002 -Days 14 -OutFile \\fs01\sec\events.ndjson
.EXAMPLE
  .\Collect-WatchHubEvents.ps1 -EnableAuditing
#>
[CmdletBinding()]
param(
  [int]$Days = 7,
  [string]$OutFile,
  [string[]]$ComputerName = @($env:COMPUTERNAME),
  [switch]$IncludeLogons,
  [switch]$EnableAuditing
)

$ErrorActionPreference = 'Continue'

if ($EnableAuditing) {
  Write-Host 'Включение журнала печати и политик аудита...' -ForegroundColor Cyan
  wevtutil sl Microsoft-Windows-PrintService/Operational /e:true
  # GUID подкатегорий не зависят от языка ОС
  auditpol /set /subcategory:"{0CCE921D-69AE-11D9-BED3-505054503030}" /success:enable /failure:disable  # File System
  auditpol /set /subcategory:"{0CCE9245-69AE-11D9-BED3-505054503030}" /success:enable /failure:disable  # Removable Storage
  auditpol /set /subcategory:"{0CCE9215-69AE-11D9-BED3-505054503030}" /success:enable /failure:disable  # Logon
  Write-Host 'Готово. Для аудита файлов задайте SACL (Аудит) на контролируемые папки: Свойства → Безопасность → Дополнительно → Аудит.' -ForegroundColor Green
  return
}

$since = (Get-Date).AddDays(-$Days)
if (-not $OutFile) {
  $OutFile = Join-Path (Get-Location) ("watchhub-events-{0}-{1}.ndjson" -f ($ComputerName -join '_'), (Get-Date -Format 'yyyyMMdd-HHmm'))
}

function Convert-Ts([datetime]$d) { $d.ToString('yyyy-MM-ddTHH:mm:ss') }

function Get-Prop($evt, [int]$i) {
  if ($evt.Properties.Count -gt $i) { return $evt.Properties[$i].Value } else { return $null }
}

$results = New-Object System.Collections.Generic.List[object]

foreach ($pc in $ComputerName) {
  Write-Host "[$pc] сбор событий с $since" -ForegroundColor Cyan
  $common = @{ ErrorAction = 'SilentlyContinue' }
  if ($pc -ne $env:COMPUTERNAME) { $common.ComputerName = $pc }

  $currentUser = ''
  try { $currentUser = [string](Get-CimInstance -ClassName Win32_ComputerSystem -ComputerName $pc -ErrorAction Stop).UserName } catch {}

  # ---- USB-накопители ----
  $usb = Get-WinEvent @common -FilterHashtable @{ LogName = 'Microsoft-Windows-Partition/Diagnostic'; Id = 1006; StartTime = $since }
  foreach ($e in $usb) {
    $xml = [xml]$e.ToXml()
    $data = @{}
    foreach ($d in $xml.Event.EventData.Data) { $data[$d.Name] = $d.'#text' }
    $capacity = 0
    if ($data['Capacity']) { [int64]::TryParse($data['Capacity'], [ref]$capacity) | Out-Null }
    if ($capacity -eq 0) { continue }   # событие отключения
    $user = $currentUser   # журнал 1006 не содержит пользователя — берём активного пользователя ПК
    $results.Add([ordered]@{
      ts = Convert-Ts $e.TimeCreated; user = ($user -replace '^.*\\', '').ToLower(); channel = 'usb'; action = 'connect'
      device = (($data['Manufacturer'] + ' ' + $data['Model']).Trim()); host = $pc
      serial = $data['SerialNumber']; bytes = 0; files = 0; source = 'Partition/Diagnostic:1006'
    })
  }

  # ---- Печать ----
  $prn = Get-WinEvent @common -FilterHashtable @{ LogName = 'Microsoft-Windows-PrintService/Operational'; Id = 307; StartTime = $since }
  foreach ($e in $prn) {
    $results.Add([ordered]@{
      ts = Convert-Ts $e.TimeCreated; user = ([string](Get-Prop $e 2)).ToLower(); channel = 'print'; action = 'print'
      subject = [string](Get-Prop $e 1); device = [string](Get-Prop $e 4); host = $pc
      bytes = [int64](Get-Prop $e 6); pages = [int](Get-Prop $e 7); source = 'PrintService:307'
    })
  }

  # ---- Доступ к файлам (агрегируем по пользователю/папке/часу, чтобы не раздувать объём) ----
  $fileEv = Get-WinEvent @common -FilterHashtable @{ LogName = 'Security'; Id = 4663; StartTime = $since } -MaxEvents 200000
  $agg = @{}
  foreach ($e in $fileEv) {
    $user = [string](Get-Prop $e 1)
    if ($user -like '*$') { continue }  # компьютерные учётки
    $obj = [string](Get-Prop $e 6)
    $mask = [string](Get-Prop $e 9)
    $folder = Split-Path $obj -Parent
    $hour = $e.TimeCreated.ToString('yyyy-MM-ddTHH:00:00')
    $action = 'read'
    if ($mask -match '0x2|0x4|0x6') { $action = 'write' }
    $key = "$user|$folder|$hour|$action"
    if (-not $agg.ContainsKey($key)) {
      $agg[$key] = [ordered]@{ ts = $hour; user = $user.ToLower(); channel = 'file'; action = $action; path = $folder; host = $pc; files = 0; source = 'Security:4663' }
    }
    $agg[$key].files++
  }
  foreach ($v in $agg.Values) { $results.Add($v) }

  # ---- Входы в систему ----
  if ($IncludeLogons) {
    $logon = Get-WinEvent @common -FilterHashtable @{ LogName = 'Security'; Id = 4624; StartTime = $since }
    foreach ($e in $logon) {
      $type = [int](Get-Prop $e 8)
      if ($type -notin 2, 10, 11) { continue }
      $user = [string](Get-Prop $e 5)
      if ($user -like '*$' -or $user -in 'SYSTEM', 'LOCAL SERVICE', 'NETWORK SERVICE') { continue }
      $results.Add([ordered]@{
        ts = Convert-Ts $e.TimeCreated; user = $user.ToLower(); channel = 'logon'; action = @{2 = 'interactive'; 10 = 'rdp'; 11 = 'cached' }[$type]
        host = $pc; ip = [string](Get-Prop $e 18); source = 'Security:4624'
      })
    }
  }
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$sw = New-Object System.IO.StreamWriter($OutFile, $false, $utf8)
foreach ($r in $results) { $sw.WriteLine(($r | ConvertTo-Json -Compress -Depth 4)) }
$sw.Close()
Write-Host ("Сохранено событий: {0} → {1}" -f $results.Count, $OutFile) -ForegroundColor Green
