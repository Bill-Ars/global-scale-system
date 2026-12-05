# ============================================================
# preparar-ambiente.ps1 — primeira instalação a partir do repositório Git
#   1) cria o .env com segredos aleatórios (se ainda não existir)
#   2) gera a CA, os certificados dos nós e as chaves JWT (se ainda não existirem)
# Depois:  docker compose up --build -d   e   .\scripts\activar-replicas.ps1
# ============================================================
$ErrorActionPreference = "Stop"
$raiz = Split-Path $PSScriptRoot -Parent
Set-Location $raiz

function Aleatorio { -join ((1..48) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) }) }

Write-Host "`n[1] Segredos (.env)" -ForegroundColor Cyan
if (Test-Path ".env") {
  Write-Host "    .env já existe — mantido"
} else {
  @(
    "# Gerado por preparar-ambiente.ps1 — NÃO enviar para o Git",
    "HMAC_MASTER=$(Aleatorio)",
    "LEGACY_SECRET=$(Aleatorio)"
  ) | Set-Content -Path ".env" -Encoding ascii
  Write-Host "    .env criado com segredos aleatórios" -ForegroundColor Green
}

Write-Host "`n[2] Certificados e chaves (pasta certs)" -ForegroundColor Cyan
if (Test-Path "certs\ca.key") {
  Write-Host "    certs\ca.key já existe — certificados mantidos"
} else {
  New-Item -ItemType Directory -Force -Path "certs" | Out-Null
  cmd /c "docker run --rm -v ""$raiz\certs:/c"" -v ""$raiz\scripts:/s:ro"" alpine:3.20 sh /s/gerar-tudo.sh 2>&1"
  if (-not (Test-Path "certs\legacy-bank.p12")) { throw "Falhou a geração dos certificados (ver mensagens acima)" }
  Write-Host "    certificados gerados" -ForegroundColor Green
}

Write-Host "`nPronto. Próximos passos:" -ForegroundColor Green
Write-Host "    .\scripts\instalar-ca.ps1            (confiar na CA no Windows)"
Write-Host "    docker compose up --build -d"
Write-Host "    .\scripts\activar-replicas.ps1"
