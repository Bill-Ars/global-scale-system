# ============================================================
# VERIFICAÇÃO COMPLETA (sem pausas) — o resultado fica em capturas\verificacao.txt
#   1) reconstrói as APIs   2) estado dos 12 nós   3) failover real na Europa
#   4) operações durante o failover   5) repõe a réplica   6) estado final
# Uso: .\scripts\verificar-tudo.ps1
# ============================================================
. "$PSScriptRoot\_comum.ps1"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $raiz
New-Item -ItemType Directory -Force -Path "$raiz\capturas" | Out-Null
$saida = "$raiz\capturas\verificacao.txt"
Start-Transcript -Path $saida -Force | Out-Null
Titulo "VERIFICAÇÃO COMPLETA DO GLOBAL-SCALE-SYSTEM  ($(Get-Date -Format 'dd/MM/yyyy HH:mm'))"

function Estado() {
  $global:Sessao = $null; Login | Out-Null
  $e = Get-Api "$API1/estado"
  $on = @($e.nos | Where-Object { $_.estado -eq "ONLINE" }).Count
  Write-Host ("    nós online (sem contar o gateway): {0}/{1}" -f $on, @($e.nos).Count)
  $e.nos | ForEach-Object { Write-Host ("      {0,-12} {1,-8} {2,-9} {3}" -f $_.id, $_.estado, $_.funcao, $(if ($_.estado -ne "ONLINE") { $_.erro } else { "$($_.latencia_ms) ms" })) }
}
function Saldo($id) { $c = Get-Api "$API1/contas/$id"; if ($c.conta) { [double]$c.conta.saldo } else { "indisponível: $($c.erro)" } }

Passo 1 "Reconstruir as APIs com as últimas correcções"
cmd /c "docker compose up -d --build --no-deps --force-recreate api-1 api-2 2>&1" | Select-Object -Last 4
Start-Sleep 15

Passo 2 "Bases de dados (ligação directa, como a API)"
cmd /c "docker exec api-1 node testar-bd.js 2>&1"

Passo 3 "Estado dos nós visto pela API"
Estado

Passo 4 "FAILOVER REAL na Europa"
$f = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq "EU" }
$primario = $f.activo
Write-Host "    primária actual da Europa: $primario"
$antes = Saldo "EU-001"; Write-Host "    saldo EU-001 antes: $antes"
$t0 = Get-Date
cmd /c "docker stop $primario >nul 2>&1"
Write-Host "    $primario PARADO às $(Get-Date -Format HH:mm:ss)" -ForegroundColor Red
$r = Post-Api "$API1/depositar" '{"conta":"EU-001","valor":50,"moeda":"EUR"}'
$seg = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
Write-Host ("    depósito 50 EUR na EU-001 -> {0} {1}  (saldo {2})  [{3} s após a queda]" -f $r.resultado, $r.erro, $r.saldo, $seg)
$r2 = Post-Api "$API1/transferir" '{"origem":"EU-001","destino":"AM-001","valor":10}'
Write-Host ("    transferência 2PC EU-001 -> AM-001 (10 EUR) -> {0} {1}" -f $r2.resultado, $r2.erro)
$f = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq "EU" }
Write-Host "    nova primária: $($f.activo)   ($($f.ultima_mudanca.accao))"
Write-Host "    saldo EU-001 depois: $(Saldo 'EU-001')  (esperado: $antes + 50 - 10 = $([double]$antes + 40))"
Estado

Passo 5 "O nó antigo volta e é reconstruído como réplica"
cmd /c "docker start $primario >nul 2>&1"; EsperarSaudavel $primario
& "$PSScriptRoot\repor-replica.ps1" -Regiao EU

Passo 6 "Estado final"
cmd /c "docker exec api-1 node testar-bd.js 2>&1"
Estado
Write-Host "`n  FIM. Resultado gravado em capturas\verificacao.txt" -ForegroundColor Cyan
Stop-Transcript | Out-Null
