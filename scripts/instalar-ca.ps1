# ============================================================
# Instala a CA do projecto como "confiavel" para o utilizador actual do Windows.
# Depois disto, o PowerShell e o browser (Chrome/Edge) aceitam os certificados
# de todos os nos (cadeado verde em https://localhost:8443).
# Correr UMA vez. O Windows pede confirmacao: responda "Sim".
# ============================================================
$ca = Join-Path $PSScriptRoot "..\certs\ca.crt"
Import-Certificate -FilePath $ca -CertStoreLocation Cert:\CurrentUser\Root | Format-List Subject, Thumbprint, NotAfter
Write-Host "CA 'GSC Root CA' instalada." -ForegroundColor Green
