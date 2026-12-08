# Starts the desktop audiobook server in the background (used by the "Book Reader desktop" logon task).
$home_ = if ($env:BOOK_READER_HOME) { $env:BOOK_READER_HOME } else { Join-Path $env:USERPROFILE "book-reader-local" }
New-Item -ItemType Directory -Force $home_ | Out-Null
$log = Join-Path $home_ "server.log"
# the last run's log is kept (appended to server.old.log), so a restart doesn't lose what happened
if (Test-Path $log) { Get-Content $log | Add-Content (Join-Path $home_ "server.old.log") -Encoding utf8 }
$node = (Get-Command node).Source
Start-Process -FilePath $node -ArgumentList "`"$PSScriptRoot\server.ts`"" -WorkingDirectory (Split-Path $PSScriptRoot) `
  -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError "$log.err"
