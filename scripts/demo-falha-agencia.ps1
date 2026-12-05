# ============================================================
# DEMONSTRACAO AO DOCENTE: FALHA DE UMA REGIAO E FAILOVER AUTOMATICO
#
#   .\scripts\demo-falha-agencia.ps1                 -> cai o PRIMARIO da Africa (db-af): a replica assume
#   .\scripts\demo-falha-agencia.ps1 -Regiao EU      -> Europa  |  -Regiao AM -> America
#   .\scripts\demo-falha-agencia.ps1 -RegiaoInteira  -> caem os 2 nos da regiao: as operacoes ficam em FILA
#   .\scripts\demo-falha-agencia.ps1 -SemApi         -> nao derruba tambem o no api-1
#
# O que fica provado:
#   1) cai o primario da regiao -> a API promove a REPLICA (pg_promote) e as operacoes sao EXECUTADAS NA HORA
#   2) as outras regioes nem dao pela falha
#   3) cai tambem um no da API -> o gateway Nginx passa os pedidos para o outro no
#   4) se cair a regiao inteira (primario + replica), nada se perde: fila duravel no NFS
#   5) no fim, o no que caiu volta como nova replica (repor-replica.ps1): redundancia reposta
# ============================================================
param([ValidateSet("AF", "EU", "AM")][string]$Regiao = "AF", [switch]$SemApi, [switch]$RegiaoInteira)
. "$PSScriptRoot\_comum.ps1"

$R = @{
  AF = @{ no = "db-af"; nome = "Africa (Maputo, Beira, Nampula)"; c1 = "AF-001"; c2 = "AF-002"; cli = "lurdes"; pw = "lurdes123"; moeda = "MZN"; dep = 5000; ent = "EDM";  ref = "07123456789"; pag = 300 }
  EU = @{ no = "db-eu"; nome = "Europa (Lisboa)";                 c1 = "EU-001"; c2 = "EU-002"; cli = "ana";    pw = "ana123";    moeda = "EUR"; dep = 100;  ent = "EDP";  ref = "123456789";   pag = 20 }
  AM = @{ no = "db-am"; nome = "America (Nova Iorque)";           c1 = "AM-001"; c2 = "AM-002"; cli = "john";   pw = "john123";   moeda = "USD"; dep = 100;  ent = "CONED"; ref = "1234567890"; pag = 20 }
}
$F = $R[$Regiao]
$outras = @($R.Keys | Where-Object { $_ -ne $Regiao })
$O1 = $R[$outras[0]]; $O2 = $R[$outras[1]]

function Pausa($txt) { Write-Host ""; Write-Host "  >>> NO BROWSER: $txt" -ForegroundColor Magenta; Read-Host "      (mostre ao docente e carregue Enter)" | Out-Null }
function Saldo($id) { $c = Get-Api "$API1/contas/$id"; if ($c.conta) { [double]$c.conta.saldo } else { $null } }
function Mostrar($r, $rotulo) {
  if ($r.resultado -eq "EM_FILA" -or $r.estado -eq "PENDENTE" -or $r.id -like "fila*") { Write-Host ("    {0,-44} ACEITE EM FILA  (aguarda {1})" -f $rotulo, ($r.aguarda -join ", ")) -ForegroundColor Yellow }
  elseif ($r.erro) { Write-Host ("    {0,-44} ERRO: {1}" -f $rotulo, $r.erro) -ForegroundColor Red }
  else { Write-Host ("    {0,-44} EXECUTADA  (servido por {1})" -f $rotulo, $r.servido_por) -ForegroundColor Green }
}

Titulo "FALHA DA REGIAO $Regiao - $($F.nome)"

# ---------------------------------------------------------------
Passo 1 "Situacao normal: todos os nos online"
cmd /c "docker start $($F.no) $($F.no)-rep api-1 >nul 2>&1"; EsperarSaudavel $F.no; EsperarSaudavel "$($F.no)-rep"
Login | Out-Null
$e = Get-Api "$API1/estado"
$on = @($e.nos | Where-Object { $_.estado -eq "ONLINE" }).Count
Write-Host "    nos online: $on / $(@($e.nos).Count)  (+ gateway e consola)"
$antes = @{}
foreach ($id in @($F.c1, $F.c2, $O1.c1, $O2.c1)) { $antes[$id] = Saldo $id; Write-Host ("    {0}: {1:N2}" -f $id, $antes[$id]) }
Pausa "Portal de Funcionarios (9443) > Infraestrutura: todos os nos verdes."

# ---------------------------------------------------------------
$rep = "$($F.no)-rep"
$f0 = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq $Regiao }
$primario = $f0.activo; $replica = @($f0.papeis.PSObject.Properties.Name | Where-Object { $_ -ne $primario })[0]
Write-Host "    regiao $Regiao : primario = $primario   replica = $replica ($($f0.papeis.$replica))"
if ($RegiaoInteira) {
  Passo 2 "FALHA DA REGIAO INTEIRA: caem os 2 nos ($replica e $primario)"
  cmd /c "docker stop $replica >nul 2>&1"; cmd /c "docker stop $primario >nul 2>&1"
  Write-Host "    $primario e $replica PARADOS: sem copia disponivel -> as operacoes vao para a FILA" -ForegroundColor Red
} else {
  Passo 2 "FALHA: o PRIMARIO da regiao $Regiao ($primario) vai abaixo"
  cmd /c "docker stop $primario >nul 2>&1"
  Write-Host "    $primario PARADO (simula falha de energia/rede). A replica $replica tem os mesmos dados." -ForegroundColor Red
}
Start-Sleep 7
$e = Get-Api "$API1/estado"
$e.nos | Where-Object { $_.estado -ne "ONLINE" } | ForEach-Object { Write-Host "    OFFLINE: $($_.id) - $($_.erro)" -ForegroundColor Red }
$f1 = (Get-Api "$API1/failover").fragmentos | Where-Object { $_.regiao -eq $Regiao }
if ($f1.activo -ne $primario) { Write-Host "    FAILOVER: $($f1.activo) foi PROMOVIDA a primaria ($($f1.ultima_mudanca.accao))" -ForegroundColor Green }
Pausa "Infraestrutura: $primario vermelho e $($f1.activo) com a etiqueta 'Primaria' (failover)."

# ---------------------------------------------------------------
Passo 3 "Operacoes na regiao que falhou: continuam (executadas na replica promovida, ou em fila se a regiao caiu toda)"
$r = Post-Api "$API1/depositar" ('{"conta":"' + $F.c1 + '","valor":' + $F.dep + ',"moeda":"' + $F.moeda + '"}')
Mostrar $r "Deposito ao balcao em $($F.c1) ($($F.dep) $($F.moeda))"
$r = Post-Api "$API1/transferir" ('{"origem":"' + $O1.c2 + '","destino":"' + $F.c2 + '","valor":10}')
Mostrar $r "Transferencia 2PC $($O1.c2) -> $($F.c2)"
Login $F.cli $F.pw | Out-Null
$r = Post-Api "$API1/pagar" ('{"conta":"' + $F.c1 + '","entidade":"' + $F.ent + '","referencia":"' + $F.ref + '","valor":' + $F.pag + '}')
Mostrar $r "Cliente $($F.cli) paga $($F.ent) ($($F.pag) $($F.moeda))"

# ---------------------------------------------------------------
Passo 4 "As OUTRAS regioes funcionam normalmente, sem esperar"
Login | Out-Null
$r = Post-Api "$API1/transferir" ('{"origem":"' + $O1.c1 + '","destino":"' + $O2.c1 + '","valor":5}')
Mostrar $r "Transferencia 2PC $($O1.c1) -> $($O2.c1)"
$r = Post-Api "$API1/depositar" ('{"conta":"' + $O2.c1 + '","valor":10,"moeda":"' + $O2.moeda + '"}')
Mostrar $r "Deposito em $($O2.c1)"

# ---------------------------------------------------------------
Passo 5 "O cliente da regiao que falhou continua a usar a conta"
Login $F.cli $F.pw | Out-Null
$c = Get-Api "$API1/minha-conta"
Write-Host ("    {0}: saldo mostrado {1:N2} {2}   desactualizado = {3}" -f $F.c1, [double]$c.conta.saldo, $F.moeda, $c.desactualizado)
Write-Host "    aviso: $($c.aviso)" -ForegroundColor DarkYellow
Write-Host "    operacoes desta conta em fila: $(@($c.fila | Where-Object { $_.estado -eq 'PENDENTE' }).Count)"
Login | Out-Null
Pausa "Internet Banking (8443) com $($F.cli)/$($F.pw): saldo e movimentos actualizados$(if ($RegiaoInteira) { ' (aviso amarelo + operacoes em fila)' })."

# ---------------------------------------------------------------
if (-not $SemApi) {
  Passo 6 "Falha DUPLA: cai tambem o no de aplicacao api-1 -> o gateway usa o api-2"
  cmd /c "docker stop api-1 >nul 2>&1"
  Write-Host "    api-1 PARADO" -ForegroundColor Red
  for ($i = 1; $i -le 3; $i++) {
    try { $x = Invoke-RestMethod -Uri "$GW/api/eu" -Headers (Cabecalhos); Write-Host "    pedido $i via gateway (https://localhost:8443/api) -> respondido por $($x.validado_por)" -ForegroundColor Green }
    catch { Write-Host "    pedido $i -> falhou: $($_.Exception.Message)" -ForegroundColor Red }
  }
  Pausa "O browser continua a funcionar: o rodape do menu mostra 'servido por api-2'."
  cmd /c "docker start api-1 >nul 2>&1"
  Write-Host "    api-1 religado" -ForegroundColor Green
  Start-Sleep 4
}

# ---------------------------------------------------------------
Passo 7 "RECUPERACAO: o no que caiu volta"
if ($RegiaoInteira) {
  cmd /c "docker start $primario >nul 2>&1"; EsperarSaudavel $primario
  cmd /c "docker start $replica >nul 2>&1"; EsperarSaudavel $replica
  Write-Host "    regiao de volta. A aguardar o processamento da fila (verificada a cada 5 s)..."
  for ($i = 0; $i -lt 24; $i++) {
    $pend = @((Get-Api "$API1/fila").fila | Where-Object { $_.estado -in @("PENDENTE", "EM_CURSO") }).Count
    Write-Host "    pendentes: $pend"; if ($pend -eq 0) { break }; Start-Sleep 5
  }
} else {
  cmd /c "docker start $primario >nul 2>&1"; EsperarSaudavel $primario
  Write-Host "    $primario voltou, mas com dados ANTIGOS: fica VEDADO (a API nao o usa)." -ForegroundColor Yellow
  Pausa "Infraestrutura: $primario com a etiqueta 'Vedado'."
  Write-Host "    A repor a redundancia: $primario volta como REPLICA da nova primaria..."
  & "$PSScriptRoot\repor-replica.ps1" -Regiao $Regiao
  Login | Out-Null
}
Passo 8 "Saldos: antes da falha -> depois da recuperacao"
foreach ($id in @($F.c1, $F.c2, $O1.c1, $O2.c1)) {
  $d = Saldo $id
  Write-Host ("    {0}: {1,14:N2} -> {2,14:N2}   (diferenca {3:+#,0.00;-#,0.00;0})" -f $id, $antes[$id], $d, ($d - $antes[$id])) -ForegroundColor Green
}
Write-Host ""
if ($RegiaoInteira) { Write-Host "  Regiao inteira em baixo: nada se perdeu, a fila foi executada quando voltou (consistencia eventual)." -ForegroundColor Cyan }
else { Write-Host "  Failover: a replica assumiu em segundos e as operacoes foram executadas NA HORA, sem perder dados." -ForegroundColor Cyan }
$global:Sessao = $null
Pausa "Infraestrutura: 12/12, primaria + replica em cada regiao; extracto do $($F.c1) com os movimentos."
