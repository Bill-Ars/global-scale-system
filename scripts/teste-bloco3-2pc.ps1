# BLOCO 3 - Transaccoes distribuidas (2PC): sucesso, rollback e queda do coordenador
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 3 - TRANSACCOES DISTRIBUIDAS (2PC)"

function MostrarTx($r) {
  Write-Host ("    resultado: {0}   tipo: {1}   pendente: {2}" -f $r.resultado, $r.tipo, $r.pendente_recuperacao)
  if ($r.motivo) { Write-Host "    motivo   : $($r.motivo)" }
  foreach ($e in $r.etapas) { Write-Host ("    - {0,-15} {1}" -f $e.fase, $e.detalhe) }
}

Passo 1 "Cambio usado"
Json (Get-Api "$API1/cambio")

Passo 2 "A) Transferencia internacional AF-001 -> EU-001 (6390 MZN)"
$a0 = (Get-Api "$API1/contas/AF-001").conta.saldo; $e0 = (Get-Api "$API1/contas/EU-001").conta.saldo
MostrarTx (Post-Api "$API1/transferir" '{"origem":"AF-001","destino":"EU-001","valor":6390}')
$a1 = (Get-Api "$API1/contas/AF-001").conta.saldo; $e1 = (Get-Api "$API1/contas/EU-001").conta.saldo
Ok "AF-001: $a0 -> $a1 MZN   |   EU-001: $e0 -> $e1 EUR"

Passo 3 "B) Saldo insuficiente AM-003 -> EU-002 (99999 USD) => ROLLBACK"
$s0 = (Get-Api "$API1/contas/EU-002").conta.saldo
MostrarTx (Post-Api "$API1/transferir" '{"origem":"AM-003","destino":"EU-002","valor":99999}')
$s1 = (Get-Api "$API1/contas/EU-002").conta.saldo
Ok "EU-002 inalterada: $s0 -> $s1 EUR"
Captura "captura-20-2pc-commit-rollback.png"

Passo 4 "C) Coordenador (api-1) morre DEPOIS da decisao -> api-2 recupera"
docker update --restart=no api-1 | Out-Null
MostrarTx (Post-Api "$API1/transferir" '{"origem":"EU-002","destino":"AM-001","valor":50,"falha":"DEPOIS_DA_DECISAO"}')
Start-Sleep 2
Write-Host "    Transaccoes PREPARADAS (a espera da fase 2):" -ForegroundColor White
Json (Get-Api "$API2/transacoes/pendentes").pendentes
Write-Host "    A aguardar a recuperacao pelo api-2 (15 s)..." ; Start-Sleep 15
Json (Get-Api "$API2/transacoes/pendentes").pendentes
cmd /c "docker logs api-2 --tail 30 2>&1" | Select-String "RECUPERADA"
Captura "captura-21-recuperacao-coordenador.png"
docker update --restart=unless-stopped api-1 | Out-Null; docker start api-1 | Out-Null; Ok "api-1 religado"

Passo 5 "D) No de BD inacessivel na fase 1 => voto NAO => ROLLBACK da tentativa => operacao guardada EM FILA"
docker stop db-am | Out-Null
$r = Post-Api "$API2/transferir" '{"origem":"AF-002","destino":"AM-002","valor":6390}'
foreach ($e in $r.tentativa.etapas) { Write-Host ("    - {0,-15} {1}" -f $e.fase, $e.detalhe) }
Write-Host "    -> $($r.resultado): $($r.mensagem)" -ForegroundColor Yellow
docker start db-am | Out-Null; EsperarSaudavel "db-am"; Start-Sleep 8; Ok "db-am religado"
$f = (Get-Api "$API1/fila").fila | Where-Object { $_.id -eq $r.id }
Ok "a mesma transferencia foi executada automaticamente: $($f.estado) (por $($f.executada_por))"
Captura "captura-22c-no-inacessivel-rollback.png"

Write-Host ""; Write-Host "Para o teste de queda do db-am A MEIO da transaccao: scripts\teste-d-falha-db.ps1" -ForegroundColor Yellow
