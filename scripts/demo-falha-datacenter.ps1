# ============================================================
# FALHA DE UM DATACENTER INTEIRO — as outras regiões assumem
#
# Replicação em ANEL: cada região guarda a cópia de outra região.
#   Lisboa      : db-eu (Europa)    + db-af-rep (cópia da África)
#   Nova Iorque : db-am (América)   + db-eu-rep (cópia da Europa)
#   Maputo      : db-af (África)    + db-am-rep (cópia da América)
# Se um datacenter cair, TODAS as regiões continuam a funcionar e a executar operações na hora:
# a região que perdeu a primária passa a ser servida pela sua cópia noutro datacenter.
#
# Uso:  .\scripts\demo-falha-datacenter.ps1 -Datacenter Lisboa      (ou NovaIorque / Maputo)
#       .\scripts\demo-falha-datacenter.ps1 -Datacenter Lisboa -SemPausas
# Resultado gravado em capturas\falha-datacenter-<nome>.txt
# ============================================================
param([ValidateSet("Lisboa", "NovaIorque", "Maputo")][string]$Datacenter = "Lisboa", [switch]$SemPausas)
. "$PSScriptRoot\_comum.ps1"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $raiz
New-Item -ItemType Directory -Force -Path "$raiz\capturas" | Out-Null
Start-Transcript -Path "$raiz\capturas\falha-datacenter-$Datacenter.txt" -Force | Out-Null

$DC = @{ Lisboa = @("db-eu", "db-af-rep"); NovaIorque = @("db-am", "db-eu-rep"); Maputo = @("db-af", "db-am-rep") }
$nos = $DC[$Datacenter]
function Pausa($t) { if (-not $SemPausas) { Write-Host "`n  >>> NO BROWSER: $t" -ForegroundColor Magenta; Read-Host "      (Enter para continuar)" | Out-Null } }
function Papeis() {
  $global:Sessao = $null; Login | Out-Null
  foreach ($f in (Get-Api "$API1/failover").fragmentos) {
    $p = $f.papeis.PSObject.Properties | ForEach-Object { "{0}={1}" -f $_.Name, $(if ($_.Value) { $_.Value } else { "EM BAIXO" }) }
    Write-Host ("    {0}: activo {1,-10} ({2})" -f $f.regiao, $f.activo, ($p -join ", "))
  }
}
function Saldo($id) { $c = Get-Api "$API1/contas/$id"; if ($c.conta) { [double]$c.conta.saldo } else { "indisponível" } }
function Op($rotulo, $r) {
  if ($r.resultado -eq "EXECUTADA" -or $r.resultado -eq "COMMIT" -or $r.estado -eq "COMMIT") { Write-Host ("    {0,-46} EXECUTADA na hora (servido por {1})" -f $rotulo, $r.servido_por) -ForegroundColor Green }
  elseif ($r.resultado -eq "EM_FILA") { Write-Host ("    {0,-46} EM FILA (aguarda {1})" -f $rotulo, ($r.aguarda -join ",")) -ForegroundColor Yellow }
  else { Write-Host ("    {0,-46} {1} {2}" -f $rotulo, $r.resultado, $r.erro) -ForegroundColor Red }
}

Titulo "FALHA DO DATACENTER DE $($Datacenter.ToUpper()) — nós: $($nos -join ' e ')"

Passo 1 "Antes da falha: as 3 regiões, cada uma com 2 cópias em datacenters diferentes"
Papeis
$antes = @{ "EU-001" = (Saldo "EU-001"); "AM-001" = (Saldo "AM-001"); "AF-002" = (Saldo "AF-002") }
$antes.GetEnumerator() | Sort-Object Name | ForEach-Object { Write-Host ("    {0}: {1}" -f $_.Name, $_.Value) }
Pausa "Infraestrutura: 12/12, primária e réplica em cada região."

Passo 2 "FALHA: o datacenter de $Datacenter fica sem energia ($($nos -join ' + ') parados)"
foreach ($n in $nos) { cmd /c "docker stop $n >nul 2>&1" }
Write-Host "    $($nos -join ' e ') PARADOS às $(Get-Date -Format HH:mm:ss)" -ForegroundColor Red

Passo 3 "Operações em TODAS as regiões, logo a seguir à falha"
Login | Out-Null
Op "Depósito 50 EUR na EU-001 (Europa)"        (Post-Api "$API1/depositar" '{"conta":"EU-001","valor":50,"moeda":"EUR"}')
Op "Depósito 20 USD na AM-001 (América)"       (Post-Api "$API1/depositar" '{"conta":"AM-001","valor":20,"moeda":"USD"}')
Op "Depósito 1000 MZN na AF-002 (África)"      (Post-Api "$API1/depositar" '{"conta":"AF-002","valor":1000,"moeda":"MZN"}')
Op "Transferência 2PC EU-001 -> AF-002 (10 EUR)" (Post-Api "$API1/transferir" '{"origem":"EU-001","destino":"AF-002","valor":10}')
Op "Transferência 2PC AM-001 -> EU-001 (5 USD)"  (Post-Api "$API1/transferir" '{"origem":"AM-001","destino":"EU-001","valor":5}')

Passo 4 "Quem está a servir cada região agora"
Papeis
Pausa "Infraestrutura: os nós de $Datacenter vermelhos; cada região continua com uma primária (noutro datacenter)."

Passo 5 "O datacenter volta: o nó que era primário fica vedado e é reconstruído como réplica"
foreach ($n in $nos) { cmd /c "docker start $n >nul 2>&1" }
foreach ($n in $nos) { EsperarSaudavel $n }
Start-Sleep 8
foreach ($f in (Get-Api "$API1/failover").fragmentos) {
  $outro = @($f.papeis.PSObject.Properties | Where-Object { $_.Name -ne $f.activo })[0]
  if ($outro.Value -eq "primario") { & "$PSScriptRoot\repor-replica.ps1" -Regiao $f.regiao; Login | Out-Null }
}

Passo 6 "Estado final e saldos"
Papeis
cmd /c "docker exec api-1 node testar-bd.js 2>&1"
$antes.GetEnumerator() | Sort-Object Name | ForEach-Object { Write-Host ("    {0}: {1} -> {2}" -f $_.Name, $_.Value, (Saldo $_.Name)) -ForegroundColor Green }
Write-Host "`n  Nenhuma região parou: com a replicação em anel, a perda de um datacenter inteiro é absorvida pelos outros dois." -ForegroundColor Cyan
Stop-Transcript | Out-Null
Pausa "Infraestrutura de novo a 12/12."
