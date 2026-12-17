$electron = Join-Path $PSScriptRoot '..\..\..\OpenKnowledge-OSS.exe'
$cli = Join-Path $PSScriptRoot '..\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $electron -PathType Leaf) -or -not (Test-Path -LiteralPath $cli -PathType Leaf)) {
  [Console]::Error.WriteLine('The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.')
  [Console]::Error.WriteLine('{"error":"ok-bundle-missing","hint":"The OpenKnowledge-OSS installation is incomplete. Rebuild it from source."}')
  exit 69
}
$env:OK_NODE_OPTIONS = $env:NODE_OPTIONS
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
$env:ELECTRON_RUN_AS_NODE = '1'
& $electron $cli @args
exit $LASTEXITCODE
