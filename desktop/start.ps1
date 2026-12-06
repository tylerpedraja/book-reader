# Starts the desktop audiobook server in the background (used by the "Book Reader desktop" logon task).
$home_ = if ($env:BOOK_READER_HOME) { $env:BOOK_READER_HOME } else { Join-Path $env:USERPROFILE "book-reader-local" }
New-Item -ItemType Directory -Force $home_ | Out-Null
$log = Join-Path $home_ "server.log"
$node = (Get-Command node).Source
Start-Process -FilePath $node -ArgumentList "`"$PSScriptRoot\server.ts`"" -WorkingDirectory (Split-Path $PSScriptRoot) `
  -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError "$log.err"
