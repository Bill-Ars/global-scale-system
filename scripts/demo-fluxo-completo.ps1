# ============================================================
# DEMONSTRACAO DO FLUXO COMPLETO (ideal depois de: reiniciar-banco.ps1 -Vazio)
#   abrir contas -> depositos -> transferencias 2PC -> banco parceiro (Saga) -> remover cliente
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "FLUXO COMPLETO DO BANCO"
$sufixo = Get-Random -Minimum 100 -Maximum 999   # permite correr varias vezes sem nomes repetidos

Passo 1 "Tres clientes abrem conta online (cada um no fragmento da sua regiao)"
$c1 = Registar "Bill Ndayisaba" "Maputo"    "AF" "bill$sufixo"  "bill123"
$c2 = Registar "Maria Costa"    "Lisboa"    "EU" "maria$sufixo" "maria123"
$c3 = Registar "Peter Brown"    "Toronto"   "AM" "peter$sufixo" "peter123"
foreach ($c in $c1, $c2, $c3) {
  if ($c.erro) { Falha $c.erro } else { Ok ("{0,-8} -> conta {1} em db-{2}  ({3})" -f $c.utilizador, $c.conta.id, $c.conta.regiao.ToLower(), (($c.passos | ForEach-Object { $_.passo }) -join " > ")) }
}

Passo 2 "Utilizador repetido -> a Saga compensa (a conta criada e apagada)"
$dup = Registar "Outro Bill" "Beira" "AF" "bill$sufixo" "outra123"
Write-Host "    $($dup.erro)" -ForegroundColor DarkYellow
foreach ($p in $dup.passos) { Write-Host ("    - {0,-22} {1,-7} {2}" -f $p.passo, $p.estado, $p.detalhe) }
Captura "captura-41-abertura-contas-saga.png"

Passo 3 "O operador deposita dinheiro ao balcao"
Login | Out-Null
foreach ($d in @(@($c1.conta.id, 250000), @($c2.conta.id, 5000), @($c3.conta.id, 4000))) {
  $r = Post-Api "$API1/depositar" ('{"conta":"' + $d[0] + '","valor":' + $d[1] + ',"origem":"Salario"}')
  Ok ("{0}: deposito {1} -> saldo {2} {3}" -f $d[0], $d[1], $r.saldo, $r.moeda)
}

Passo 4 "Bill (cliente) entra e transfere para a Maria: Maputo -> Lisboa (2PC entre db-af e db-eu)"
Login "bill$sufixo" "bill123" | Out-Null
$r = Post-Api "$API1/transferir" ('{"origem":"' + $c1.conta.id + '","destino":"' + $c2.conta.id + '","valor":12780}')
Write-Host ("    {0}: -{1} {2}  ->  +{3} {4}" -f $r.resultado, $r.origem.debito, $r.origem.moeda, $r.destino.credito, $r.destino.moeda) -ForegroundColor Green
foreach ($e in $r.etapas) { Write-Host ("    - {0,-15} {1}" -f $e.fase, $e.detalhe) }

Passo 5 "Maria (cliente) transfere para o Peter: Lisboa -> Toronto (2PC entre db-eu e db-am)"
Login "maria$sufixo" "maria123" | Out-Null
$r = Post-Api "$API2/transferir" ('{"origem":"' + $c2.conta.id + '","destino":"' + $c3.conta.id + '","valor":100}')
Write-Host ("    {0} (coordenador {1}): -{2} {3}  ->  +{4} {5}" -f $r.resultado, $r.coordenador, $r.origem.debito, $r.origem.moeda, $r.destino.credito, $r.destino.moeda) -ForegroundColor Green

Passo 6 "Peter envia para o banco parceiro (Saga + XML com o sistema Java)"
Login "peter$sufixo" "peter123" | Out-Null
$r = Post-Api "$API1/parceiro/transferir" ('{"origem":"' + $c3.conta.id + '","conta_parceiro":"PB-002","valor":250}')
Write-Host "    $($r.resultado)" -ForegroundColor Green
foreach ($p in $r.passos) { Write-Host ("    - {0,-20} {1}" -f $p.passo, $p.detalhe) }

Passo 7 "Peter tenta mexer na conta da Maria -> bloqueado"
$x = Post-Api "$API1/transferir" ('{"origem":"' + $c2.conta.id + '","destino":"' + $c3.conta.id + '","valor":1}')
Write-Host "    $($x.erro)" -ForegroundColor Red
Captura "captura-42-fluxo-transferencias.png"

Passo 8 "Visao do operador: todos os clientes e saldos"
Login | Out-Null
(Get-Api "$API1/clientes").clientes | Where-Object { $_.papel -eq "CLIENTE" } | Format-Table utilizador, nome, conta, saldo, moeda -AutoSize

Passo 9 "O operador remove um cliente (conta + movimentos + utilizador)"
$rm = Delete-Api "$API1/clientes/peter$sufixo"
Ok "removido: $($rm.utilizador) (conta $($rm.conta.id), saldo final $($rm.conta.saldo_final))"
$l = Login "peter$sufixo" "peter123"; Write-Host "    login do peter depois de removido: $($l.erro)" -ForegroundColor DarkYellow
$global:Sessao = $null
Captura "captura-43-gestao-clientes.png"
