# 把打包好的程序做成发布用的整合包：release\TokenDock-win-x64.zip（解压就能用）和它的 SHA256 校验文件。
# zip 里没有外层文件夹，解压后 TokenDock.exe 直接在解压的位置里（README「安装」一节按这个写）。
# 用法（先 npm run package）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-release-zip.ps1
$ErrorActionPreference = 'Stop'
$app = Split-Path -Parent $PSScriptRoot
$src = Join-Path $app 'release\TokenDock-win32-x64'
$stage = Join-Path $app 'release\stage'
$zip = Join-Path $app 'release\TokenDock-win-x64.zip'
if (-not (Test-Path (Join-Path $src 'TokenDock.exe'))) { throw '没找到打包好的程序，先运行 npm run package' }

if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
Copy-Item -Recurse $src $stage
# 安装包根目录的 LICENSE 是 Electron 的，TokenDock 自己的许可和说明换个名字放进去
Copy-Item (Join-Path $app 'LICENSE') (Join-Path $stage 'TokenDock-LICENSE.txt')
Copy-Item (Join-Path $app 'README.md') (Join-Path $stage 'TokenDock-README.md')

if (Test-Path $zip) { Remove-Item -Force $zip }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Remove-Item -Recurse -Force $stage

$hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
# 和 sha256sum 的格式一样：哈希、两个空格、文件名
[System.IO.File]::WriteAllText("$zip.sha256", "$hash  TokenDock-win-x64.zip`n", (New-Object System.Text.UTF8Encoding $false))
"整合包：$zip（$([math]::Round((Get-Item $zip).Length / 1MB)) MB）"
"SHA256：$hash"
