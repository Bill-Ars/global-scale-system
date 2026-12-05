# ============================================================
# OPERACOES BANCARIAS: multi-moeda, deposito/levantamento ao balcao (PIN e codigo), pagamentos, PDF
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "OPERACOES BANCARIAS (5 MOEDAS, PAGAMENTOS, EXTRACTO PDF)"
Login | Out-Null

Passo 1 "Moedas aceites e cambio (base USD)"
$m = Get-Api "$API1/moedas"
$m.moedas | Format-Table codigo, nome, valor_em_usd -AutoSize

Passo 2 "Depositos ao balcao em moedas diferentes -> convertidos para a moeda da conta"
foreach ($d in @(@("AF-001", 100, "USD"), @("EU-001", 50000, "MZN"), @("AM-002", 200, "EUR"), @("AF-002", 1000, "ZAR"), @("EU-002", 100, "GBP"))) {
  $r = Post-Api "$API1/depositar" ('{"conta":"' + $d[0] + '","valor":' + $d[1] + ',"moeda":"' + $d[2] + '"}')
  if ($r.erro) { Falha "$($d[0]): $($r.erro)" } else { Ok ("{0}: {1}  -> saldo {2} {3}" -f $r.conta, $r.cambio, $r.saldo, $r.moeda) }
}

Passo 3 "Deposito feito por outra pessoa, acima de 1000 USD (exige identificacao e origem dos fundos)"
$r = Post-Api "$API1/depositar" '{"conta":"AF-001","valor":2000,"moeda":"USD","depositante":"Maria Cossa"}'
Write-Host "    sem documento nem origem -> $($r.erro)" -ForegroundColor DarkYellow
$r = Post-Api "$API1/depositar" '{"conta":"AF-001","valor":2000,"moeda":"USD","depositante":"Maria Cossa","documento":"110100123456B"}'
Write-Host "    sem origem dos fundos   -> $($r.erro)" -ForegroundColor DarkYellow
$r = Post-Api "$API1/depositar" '{"conta":"AF-001","valor":2000,"moeda":"USD","depositante":"Maria Cossa","documento":"110100123456B","origem":"Remessa do exterior"}'
Ok ("{0}: {1} -> saldo {2} {3}" -f $r.conta, $r.cambio, $r.saldo, $r.moeda)
$txDeposito = $r.txId

Passo 4 "Levantamento com o titular presente: documento conferido + PIN (palavra-passe) do cliente"
$r = Post-Api "$API1/levantar" '{"conta":"AM-001","metodo":"PIN","valor":100,"moeda":"GBP","documento_conferido":true,"password_cliente":"errada"}'
Write-Host "    PIN errado               -> $($r.erro)" -ForegroundColor DarkYellow
$r = Post-Api "$API1/levantar" '{"conta":"AM-001","metodo":"PIN","valor":100,"moeda":"GBP","documento_conferido":true,"password_cliente":"john123"}'
Ok ("{0}: {1} -> saldo {2} {3}  ({4})" -f $r.conta, $r.cambio, $r.saldo, $r.moeda, $r.descricao)
$r = Post-Api "$API1/levantar" '{"conta":"AF-001","metodo":"PIN","valor":999999,"moeda":"MZN","documento_conferido":true,"password_cliente":"lurdes123"}'
Write-Host "    acima do saldo           -> $($r.erro)" -ForegroundColor DarkYellow

Passo 5 "Levantamento sem cartao: a cliente gera um codigo; o balcao usa-o (uma so vez)"
Login "lurdes" "lurdes123" | Out-Null
$c = Post-Api "$API1/codigos" '{"valor":500}'
Ok ("Codigo gerado no Internet Banking: {0}  ({1} {2}, valido ate {3})" -f $c.codigo, $c.valor, $c.moeda, ([datetime]$c.expira_em).ToLocalTime().ToString("HH:mm"))
Login | Out-Null
$corpo = '{"conta":"AF-001","metodo":"CODIGO","codigo":"' + $c.codigo + '"}'
$r = Post-Api "$API1/levantar" $corpo
Ok ("Balcao: {0} entregues -> saldo {1} {2}" -f $r.entregue, $r.saldo, $r.moeda)
$r = Post-Api "$API1/levantar" $corpo
Write-Host "    o mesmo codigo de novo   -> $($r.erro)" -ForegroundColor DarkYellow

Passo 6 "Comprovativo do deposito em PDF (pasta capturas)"
$comp = Join-Path $PSScriptRoot "..\capturas\comprovativo-deposito.pdf"
Invoke-WebRequest "$API1/comprovativo.pdf?conta=AF-001&tx=$txDeposito" -Headers (Cabecalhos) -OutFile $comp -UseBasicParsing
Ok "PDF gravado: $((Resolve-Path $comp).Path)"
Captura "captura-45-multimoeda-deposito-levantamento.png"

Passo 7 "Pagamento de servicos (cliente lurdes, na sua conta)"
Login "lurdes" "lurdes123" | Out-Null
foreach ($p in @(@("EDM", "07123456789", 1500), @("FIPAG", "1029384", 850), @("VODACOM", "841234567", 200))) {
  $r = Post-Api "$API1/pagar" ('{"conta":"AF-001","entidade":"' + $p[0] + '","referencia":"' + $p[1] + '","valor":' + $p[2] + '}')
  Ok ("{0} ref. {1}: -{2} {3} -> saldo {4}" -f $r.entidade, $r.referencia, $r.debitado, $r.moeda, $r.saldo)
}

Passo 8 "Extracto do mes (JSON)"
$e = Get-Api "$API1/extrato"
Write-Host ("    {0} ({1}) - {2} a {3}" -f $e.titular, $e.conta, $e.periodo.de, $e.periodo.ate)
Write-Host ("    saldo inicial {0} | creditos {1} | debitos {2} | saldo final {3} {4}" -f $e.saldo_inicial, $e.total_creditos, $e.total_debitos, $e.saldo_final, $e.moeda)
$e.movimentos | Select-Object -Last 6 | ForEach-Object { Write-Host ("    {0}  {1,-55} {2,12} {3,12}  saldo {4}" -f ([datetime]$_.data).ToString("dd/MM HH:mm"), $_.descricao, $_.debito, $_.credito, $_.saldo) }

Passo 9 "Extracto em PDF (guardado na pasta capturas)"
$destino = Join-Path $PSScriptRoot "..\capturas\extracto-AF-001.pdf"
Invoke-WebRequest "$API1/extrato.pdf" -Headers (Cabecalhos) -OutFile $destino -UseBasicParsing
Ok "PDF gravado: $((Resolve-Path $destino).Path)"
Start-Process $destino
$global:Sessao = $null
Captura "captura-46-pagamentos-extracto.png"
