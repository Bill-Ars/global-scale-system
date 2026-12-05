# ============================================================
# REPOR A REDUNDÂNCIA depois de um failover
# O nó que caiu ficou VEDADO (tem dados antigos). Este script apaga-lhe os dados
# e volta a criá-lo como RÉPLICA do novo primário. Nenhum dado se perde: tudo está no primário.
# Uso:  .\scripts\repor-replica.ps1 -Regiao EU     (ou AM / AF)
# ============================================================
param([Parameter(Mandatory = $true)][ValidateSet("EU", "AM", "AF")][string]$Regiao)
. "$PSScriptRoot\_comum.ps1"
Set-Location (Resolve-Path (Join-Path $PSScriptRoot ".."))
Titulo "REPOR RÉPLICA DA REGIÃO $Regiao"

Login | Out-Null
$frag = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq $Regiao }
if (-not $frag) { Falha "Não consegui ler o estado da região (a API está a correr?)."; exit 1 }
$activo = $frag.activo
$nomes = @($frag.papeis.PSObject.Properties.Name)
$alvo = $nomes | Where-Object { $_ -ne $activo }
$papelAlvo = $frag.papeis.$alvo
Write-Host "    primário activo: $activo     nó a repor: $alvo (estado actual: $(if ($papelAlvo) { $papelAlvo } else { 'em baixo' }))"
if ($papelAlvo -eq "replica") { Ok "$alvo já é réplica de $activo. Nada a fazer."; exit 0 }
if ($frag.papeis.$activo -ne "primario") { Falha "O primário $activo não está acessível. Não é seguro repor agora."; exit 1 }

Passo 1 "Apagar os dados antigos de $alvo"
# (JSON em vez de um modelo com aspas: o PowerShell 5.1 corta aspas dentro de argumentos)
$mounts = docker inspect $alvo --format '{{json .Mounts}}' 2>$null | ConvertFrom-Json
$vol = ($mounts | Where-Object { $_.Destination -eq '/var/lib/postgresql/data' }).Name
if (-not $vol) { $vol = (docker volume ls -q | Where-Object { $_ -like "*_$alvo-data" } | Select-Object -First 1) }
cmd /c "docker rm -f $alvo >nul 2>&1"
if ($vol) {
  cmd /c "docker volume rm $vol 2>&1"
  if (docker volume ls -q | Where-Object { $_ -eq $vol }) { Falha "Não consegui apagar o volume $vol."; exit 1 }
  Ok "volume $vol apagado"
} else { Falha "Não encontrei o volume de dados de $alvo."; exit 1 }

Passo 2 "Recriar $alvo como RÉPLICA de $activo"
$var = ($alvo.ToUpper() -replace "-", "_")                  # ex.: DB_EU ou DB_EU_REP
Set-Item "env:MODO_$var" "replica"
Set-Item "env:ORIGEM_$var" $activo
cmd /c "docker compose up -d --no-deps $alvo 2>&1"
for ($i = 0; $i -lt 60; $i++) { $s = docker inspect -f "{{.State.Health.Status}}" $alvo 2>$null; if ($s -eq "healthy") { break }; Start-Sleep 2 }
Remove-Item "env:MODO_$var", "env:ORIGEM_$var" -ErrorAction SilentlyContinue
Start-Sleep 6

Passo 3 "Verificação"
$frag = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq $Regiao }
$frag.papeis.PSObject.Properties | ForEach-Object { Write-Host "    $($_.Name) = $($_.Value)" }
if ($frag.papeis.$alvo -eq "replica") { Ok "Redundância reposta: $activo (primário) -> $alvo (réplica)" } else { Falha "$alvo ainda não está como réplica." }
$global:Sessao = $null
