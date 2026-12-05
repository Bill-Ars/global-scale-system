# ============================================================
# CONTINUIDADE: a regiao America cai INTEIRA (primario + replica) e as operacoes CONTINUAM em fila
#   - operacoes para a America sao aceites EM FILA (202) e executadas quando o no volta
#   - as outras regioes funcionam normalmente
#   - as leituras devolvem o ultimo estado conhecido (cache)
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "REGIAO EM BAIXO: AS OPERACOES CONTINUAM"
Login | Out-Null
function Saldo($id) { $c = Get-Api "$API1/contas/$id"; if ($c.conta) { $c.conta.saldo } else { "(indisponivel)" } }

Passo 1 "Saldos antes da falha"
$a1 = Saldo "AM-001"; $a2 = Saldo "AM-002"
Write-Host "    AM-001 = $a1 USD    AM-002 = $a2 USD"

Passo 2 "A DERRUBAR a regiao America INTEIRA (db-am e a sua replica db-am-rep)"
docker stop db-am-rep | Out-Null; docker stop db-am | Out-Null
Write-Host "    db-am e db-am-rep PARADOS (sem copia disponivel: so resta a fila)" -ForegroundColor Red

Passo 3 "Deposito de 200 EUR na AM-002 (regiao em baixo)"
$r = Post-Api "$API1/depositar" '{"conta":"AM-002","valor":200,"moeda":"EUR"}'
Write-Host "    -> $($r.resultado): $($r.mensagem)" -ForegroundColor Yellow

Passo 4 "Transferencia Lisboa -> Nova Iorque (EU-001 -> AM-001)"
$r = Post-Api "$API2/transferir" '{"origem":"EU-001","destino":"AM-001","valor":100}'
Write-Host "    -> $($r.resultado) (aguarda $($r.aguarda -join ', '))" -ForegroundColor Yellow

Passo 5 "As outras regioes continuam a funcionar normalmente (EU -> AF)"
$r = Post-Api "$API1/transferir" '{"origem":"EU-002","destino":"AF-002","valor":10}'
Write-Host "    -> $($r.resultado) imediatamente" -ForegroundColor Green

Passo 6 "Cliente john consulta a conta: ultimo saldo conhecido (cache)"
Login "john" "john123" | Out-Null
$c = Get-Api "$API1/minha-conta"
Write-Host "    saldo mostrado: $($c.conta.saldo) USD   desactualizado: $($c.desactualizado)"
Write-Host "    aviso: $($c.aviso)" -ForegroundColor DarkYellow
Login | Out-Null

Passo 7 "Fila de operacoes (no NFS, partilhada por api-1 e api-2)"
(Get-Api "$API1/fila").fila | Select-Object -First 4 | Format-Table tipo, estado, @{n="aguarda";e={$_.aguarda -join ","}}, aceite_por -AutoSize
Captura "captura-47-regiao-em-baixo-fila.png"

Passo 8 "A RELIGAR o db-am e a aguardar o processamento automatico da fila..."
docker start db-am | Out-Null; EsperarSaudavel "db-am"; docker start db-am-rep | Out-Null; EsperarSaudavel "db-am-rep"; Start-Sleep 12
(Get-Api "$API1/fila").fila | Select-Object -First 4 | Format-Table tipo, estado, executada_por, executada_em -AutoSize
Write-Host "    AM-001: $a1 -> $(Saldo 'AM-001') USD" -ForegroundColor Green
Write-Host "    AM-002: $a2 -> $(Saldo 'AM-002') USD" -ForegroundColor Green
$global:Sessao = $null
Captura "captura-48-fila-executada.png"
