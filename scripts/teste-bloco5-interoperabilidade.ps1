# ============================================================
# BLOCO 5 - Interoperabilidade: Node.js (JSON) <-> banco parceiro legado (Java, XML)
#           + transferencia externa com o padrao SAGA (compensacao)
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 5 - INTEROPERABILIDADE (JAVA + XML) E SAGA"

function MostrarSaga($r) {
  if ($r.erro) { Falha $r.erro; return }
  $cor = if ($r.resultado -eq "CONCLUIDA") { "Green" } else { "Yellow" }
  Write-Host "    resultado: $($r.resultado)  (coordenador $($r.coordenador))" -ForegroundColor $cor
  foreach ($p in $r.passos) { Write-Host ("    - {0,-20} {1}" -f $p.passo, $(if ($p.detalhe) { $p.detalhe } else { $p.resultado })) }
}
function Saldo($id) { (Get-Api "$API1/contas/$id").conta.saldo }

Passo 1 "O sistema legado e outro no, noutra tecnologia (Java)"
docker exec legacy-bank sh -c "java -version 2>&1" | Select-Object -First 1
cmd /c "docker logs legacy-bank 2>&1" | Select-Object -First 1

Passo 2 "Contas do banco parceiro: o Java responde em XML, a API converte para JSON"
$c = Get-Api "$API1/parceiro/contas"
Write-Host "    XML recebido do Java:" -ForegroundColor White
Write-Host ("    " + $c.xml_recebido.Substring(0, [Math]::Min(230, $c.xml_recebido.Length)) + "...")
Write-Host "    Convertido para JSON (integridade da resposta HMAC: $($c.integridade_resposta)):" -ForegroundColor White
$c.contas | Format-Table Id, Titular, Moeda, Saldo -AutoSize
Captura "captura-28-legado-java-xml.png"

Passo 3 "SAGA com sucesso: AF-001 (Maputo) -> PB-001 (Joanesburgo), 6390 MZN"
$antes = Saldo "AF-001"
$r = Post-Api "$API1/parceiro/transferir" '{"origem":"AF-001","conta_parceiro":"PB-001","valor":6390}'
MostrarSaga $r
Write-Host "    XML ENVIADO  (Node -> Java):" -ForegroundColor White; Write-Host "    $($r.xml_enviado)"
Write-Host "    XML RECEBIDO (Java -> Node):" -ForegroundColor White; Write-Host "    $($r.xml_recebido)"
Ok "AF-001: $antes -> $(Saldo 'AF-001') MZN"
Captura "captura-29-saga-sucesso-xml.png"

Passo 4 "SAGA com COMPENSACAO: conta inexistente no parceiro (PB-999)"
$antes = Saldo "EU-001"
MostrarSaga (Post-Api "$API1/parceiro/transferir" '{"origem":"EU-001","conta_parceiro":"PB-999","valor":50}')
Ok "EU-001: $antes -> $(Saldo 'EU-001') EUR (debito estornado)"

Passo 5 "SAGA com COMPENSACAO: o mainframe falha (simulado)"
$antes = Saldo "AM-001"
MostrarSaga (Post-Api "$API1/parceiro/transferir" '{"origem":"AM-001","conta_parceiro":"PB-002","valor":100,"simular_falha":true}')
Ok "AM-001: $antes -> $(Saldo 'AM-001') USD (debito estornado)"

Passo 6 "SAGA com COMPENSACAO: regra de negocio do parceiro (limite de 3000 USD por operacao)"
MostrarSaga (Post-Api "$API1/parceiro/transferir" '{"origem":"AF-001","conta_parceiro":"PB-002","valor":200000}')
Captura "captura-30-saga-compensacao.png"

Passo 7 "Seguranca da integracao: idempotencia, adulteracao e XXE (testes directos ao Java)"
docker exec api-1 node teste-legado.js

Passo 8 "Registo da Saga no NFS e log do sistema legado"
docker exec nfs-server sh -c "tail -n 12 /exports/saga.log" | ForEach-Object { $l = $_ | ConvertFrom-Json; Write-Host ("    {0} {1,-20} {2}" -f $l.saga, $l.passo, $l.detalhe) }
Write-Host "    --- log do legacy-bank (Java):" -ForegroundColor White
cmd /c "docker logs legacy-bank --tail 8 2>&1"
Captura "captura-31-legado-seguranca-logs.png"
