# ============================================================
# TESTE D - Queda de um no de BD A MEIO de uma transaccao 2PC
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "TESTE D - QUEDA DO db-am A MEIO DO 2PC"
$conta = "AM-002"

Passo 0 "Saldo inicial de $conta"
$antes = (Get-Api "$API1/contas/$conta").conta.saldo
Write-Host "    $conta = $antes USD"

Passo 1 "A iniciar a transferencia AF-002 -> $conta (6390 MZN = 100 USD) com pausa de 15 s entre as fases"
$corpo = '{"origem":"AF-002","destino":"AM-002","valor":6390,"pausa_ms":15000}'
$h = (Cabecalhos) + (Assinar $corpo)
$job = Start-Job -ScriptBlock {
  param($url, $corpo, $h)
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  try { Invoke-RestMethod -Method POST -Uri $url -ContentType "application/json" -Body $corpo -Headers $h | ConvertTo-Json -Depth 6 }
  catch { $_.ErrorDetails.Message }
} -ArgumentList "$API1/transferir", $corpo, $h

Start-Sleep -Seconds 5
Passo 2 "FASE 1 concluida (votos recolhidos). A DERRUBAR o db-am durante a pausa..."
docker stop db-am | Out-Null
Write-Host "    db-am PARADO" -ForegroundColor Red

Passo 3 "A aguardar a resposta do coordenador (fase 2)..."
$resp = Receive-Job -Job $job -Wait -AutoRemoveJob | ConvertFrom-Json
Write-Host "    resultado            : $($resp.resultado)"
Write-Host "    pendente_recuperacao : $($resp.pendente_recuperacao)"
foreach ($e in $resp.etapas) { Write-Host ("    - {0,-15} {1}" -f $e.fase, $e.detalhe) }
Captura "captura-22a-db-am-cai-durante-2pc.png"

Passo 4 "A religar o db-am..."
docker start db-am | Out-Null; EsperarSaudavel "db-am"
Write-Host "    db-am LIGADO" -ForegroundColor Green

Passo 5 "A aguardar a ronda de recuperacao (15 s)..."
Start-Sleep -Seconds 15

Passo 6 "Resultado final"
$depois = (Get-Api "$API1/contas/$conta").conta.saldo
Write-Host "    $conta : $antes -> $depois USD" -ForegroundColor Green
Write-Host "    Pendentes:"; Json (Get-Api "$API1/transacoes/pendentes").pendentes
Write-Host "    Logs de recuperacao:"
cmd /c "docker logs api-1 --tail 40 2>&1" | Select-String "RECUPERADA"
cmd /c "docker logs api-2 --tail 40 2>&1" | Select-String "RECUPERADA"
Captura "captura-22b-recuperacao-saldo-final.png"
