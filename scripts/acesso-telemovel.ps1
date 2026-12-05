# ============================================================
# Abrir o Internet Banking (clientes) a partir de TELEMÓVEIS na mesma rede Wi-Fi.
#   1) descobre o IP deste PC na rede local
#   2) volta a emitir o certificado do gateway com esse IP (assinado pela CA do projecto)
#   3) abre na Firewall do Windows SÓ as portas dos clientes (8443 e 8080), só para a rede local
#   4) recria o gateway e mostra o endereço a abrir no telemóvel
# O Portal de Funcionários (9443) continua acessível APENAS neste PC.
#
# Uso: PowerShell COMO ADMINISTRADOR, na pasta do projecto:
#   .\scripts\acesso-telemovel.ps1
# Se o IP do PC mudar (outra rede Wi-Fi), corra de novo.
# ============================================================
. "$PSScriptRoot\_comum.ps1"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..")

Titulo "ACESSO PELO TELEMOVEL - INTERNET BANKING"

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  Falha "Abra o PowerShell como Administrador (botao direito > Executar como administrador) e corra de novo."
  exit 1
}

Passo 1 "IP deste PC na rede local"
$cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq "Up" -and $_.InterfaceAlias -notmatch "vEthernet|WSL|Docker|VirtualBox|VMware" } | Select-Object -First 1
if (-not $cfg) { Falha "Nao encontrei nenhuma rede ligada. Ligue o PC ao Wi-Fi e corra de novo."; exit 1 }
$IP = ($cfg.IPv4Address | Select-Object -First 1).IPAddress
Ok ("Rede: {0}  ->  IP {1}" -f $cfg.InterfaceAlias, $IP)

Passo 2 "Certificado do gateway com o IP $IP (assinado pela GSC Root CA)"
cmd /c "docker run --rm --entrypoint sh -v ""$raiz\certs:/c"" -v ""$raiz\scripts:/s:ro"" nginx:1.27-alpine /s/emitir-gateway.sh $IP /c 2>&1"
if ($LASTEXITCODE -ne 0) { Falha "Nao foi possivel emitir o certificado (o Docker Desktop esta ligado?)."; exit 1 }

Passo 3 "Firewall do Windows: permitir 8443 e 8080 apenas a partir da rede local"
$nome = "Global-Scale-System - Internet Banking (telemovel)"
Get-NetFirewallRule -DisplayName $nome -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $nome -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443,8080 -RemoteAddress LocalSubnet -Profile Any | Out-Null
Ok "Regra criada: TCP 8443, 8080 <- LocalSubnet  (9443 NAO foi aberta)"

Passo 4 "Recriar o gateway com o certificado novo"
cmd /c "docker compose -f ""$raiz\docker-compose.yml"" up -d --force-recreate gateway 2>&1"
Start-Sleep 3
try { $r = Invoke-WebRequest -UseBasicParsing -Uri "https://localhost:8443/" -TimeoutSec 5; Ok "Gateway responde (HTTP $($r.StatusCode))" }
catch { Falha "O gateway nao respondeu: $($_.Exception.Message)" }

Write-Host ""
Write-Host "  ================================================================" -ForegroundColor Cyan
Write-Host "   No TELEMOVEL (ligado a mesma rede Wi-Fi que este PC):" -ForegroundColor Cyan
Write-Host ""
Write-Host "   1) Instalar a CA (uma vez):   http://$IP`:8080/ca.crt" -ForegroundColor White
Write-Host "   2) Abrir o banco:             https://$IP`:8443" -ForegroundColor Green
Write-Host ""
Write-Host "   Portal de Funcionarios: so neste PC -> https://localhost:9443" -ForegroundColor DarkGray
Write-Host "  ================================================================" -ForegroundColor Cyan
