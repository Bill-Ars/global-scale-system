# ============================================================
# REINICIAR O BANCO DO ZERO
#   powershell -ExecutionPolicy Bypass -File scripts\reiniciar-banco.ps1           -> dados de demonstracao (9 contas, 4 utilizadores)
#   powershell -ExecutionPolicy Bypass -File scripts\reiniciar-banco.ps1 -Vazio    -> banco VAZIO (so o operador)
#
# Apaga TODOS os dados: contas e movimentos (3 BD), logs do NFS (auditoria, 2PC, Saga, nonces)
# e o registo de utilizadores do no auth. Depois volta a arrancar os 10 nos.
# ============================================================
param([switch]$Vazio)
$ErrorActionPreference = "Continue"
Set-Location (Join-Path $PSScriptRoot "..")

Write-Host ""
Write-Host "  ATENCAO: todos os dados do banco vao ser apagados." -ForegroundColor Yellow
if ((Read-Host "  Escreva SIM para continuar") -ne "SIM") { Write-Host "  Cancelado."; exit }

Write-Host "`n[1] A parar os nos e a apagar os volumes (dados, logs, utilizadores)..." -ForegroundColor Cyan
docker compose down -v --remove-orphans

if ($Vazio) { $env:BANCO_VAZIO = "1"; Write-Host "`n[2] Modo: BANCO VAZIO (so o operador)" -ForegroundColor Cyan }
else        { $env:BANCO_VAZIO = "0"; Write-Host "`n[2] Modo: DADOS DE DEMONSTRACAO" -ForegroundColor Cyan }

Write-Host "`n[3] A arrancar os 10 nos..." -ForegroundColor Cyan
docker compose up --build -d
Remove-Item Env:\BANCO_VAZIO -ErrorAction SilentlyContinue

Write-Host "`n[4] A aguardar que as APIs fiquem prontas..." -ForegroundColor Cyan
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
for ($i = 0; $i -lt 60; $i++) { try { Invoke-RestMethod "https://localhost:3001/info" -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep 1 } }
docker compose ps --format "table {{.Name}}\t{{.Status}}"
Write-Host "`n  Banco reiniciado. Consola: https://localhost:8443   (operador / op123)" -ForegroundColor Green
