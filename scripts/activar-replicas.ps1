# ============================================================
# ACTIVAR A REPLICAÇÃO: cada região passa a ter 2 nós PostgreSQL (primário + réplica)
#   1) certificados das BD válidos para os 2 nós de cada região
#   2) primários recriados (regra de replicação no pg_hba, arranque novo) — os dados mantêm-se
#   3) réplicas criadas: copiam os dados do primário (pg_basebackup) e seguem-no em tempo real
#   4) APIs reconstruídas com o failover automático
# Uso (uma vez):  .\scripts\activar-replicas.ps1
# ============================================================
. "$PSScriptRoot\_comum.ps1"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $raiz
Titulo "ACTIVAR REPLICAÇÃO E FAILOVER DAS BASES DE DADOS"

Passo 1 "Certificados das BD com os 2 nomes de cada região (db-xx e db-xx-rep)"
cmd /c "docker run --rm --entrypoint sh -v ""$raiz\certs:/c"" -v ""$raiz\scripts:/s:ro"" nginx:1.27-alpine /s/emitir-certs-bd.sh /c 2>&1"
if ($LASTEXITCODE -ne 0) { Falha "Não foi possível emitir os certificados."; exit 1 }

Passo 2 "Recriar os primários (db-eu, db-am, db-af) — os dados ficam nos volumes"
cmd /c "docker compose up -d --no-deps --force-recreate db-eu db-am db-af 2>&1"
foreach ($n in "db-eu", "db-am", "db-af") { EsperarSaudavel $n; Ok "$n pronto" }

Passo 3 "Criar as réplicas (cópia inicial + streaming replication)"
cmd /c "docker compose up -d --no-deps db-eu-rep db-am-rep db-af-rep 2>&1"
foreach ($n in "db-eu-rep", "db-am-rep", "db-af-rep") {
  for ($i = 0; $i -lt 60; $i++) { $s = docker inspect -f "{{.State.Health.Status}}" $n 2>$null; if ($s -eq "healthy") { break }; Start-Sleep 2 }
  $rec = (docker exec $n psql -U gsc -d banco -Atc "select pg_is_in_recovery()" 2>$null)
  if ($rec -eq "t") { Ok "$n em modo réplica (a receber o WAL)" } else { Falha "$n não ficou em modo réplica: $rec" }
}

Passo 4 "Reconstruir as APIs com o failover automático"
cmd /c "docker compose up -d --build --no-deps api-1 api-2 2>&1"
Start-Sleep 8

Passo 5 "Estado da replicação em cada região"
$global:Sessao = $null; Login | Out-Null
$f = Get-Api "$API1/failover"
foreach ($x in $f.fragmentos) {
  $p = $x.papeis.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }
  Ok ("{0}: activo = {1}   ({2})" -f $x.regiao, $x.activo, ($p -join ", "))
}
foreach ($r in "eu", "am", "af") {
  $lag = docker exec "db-$r" psql -U gsc -d banco -Atc "select application_name || ' ' || state || ' (atraso ' || coalesce(replay_lag::text,'0') || ')' from pg_stat_replication" 2>$null
  Write-Host "    db-$r envia o WAL para: $lag" -ForegroundColor DarkGray
}
Write-Host ""
Write-Host "  Pronto. No Portal de Funcionários > Infraestrutura aparecem 12 nós (6 de BD: PRIMÁRIA / RÉPLICA)." -ForegroundColor Cyan
