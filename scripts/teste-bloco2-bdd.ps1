# BLOCO 2 - Base de Dados Distribuida (3 fragmentos)
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 2 - BASE DE DADOS DISTRIBUIDA"

Passo 1 "Cada fragmento so tem as suas contas"
foreach ($db in "db-eu","db-am","db-af") { Write-Host "  --- $db" -ForegroundColor White; docker exec $db psql -U gsc -d banco -c "SELECT id, titular, moeda, saldo FROM contas ORDER BY id;" }
Captura "captura-13-14-fragmentos.png"

Passo 2 "Transparencia de localizacao: o mesmo pedido vai a nos diferentes"
foreach ($id in "EU-001","AM-002","AF-001") { $c = Get-Api "$API1/contas/$id"; Write-Host ("    {0} -> fragmento {1} no {2}  ({3} {4})" -f $id, $c.fragmento, $c.no_bd, $c.conta.saldo, $c.conta.moeda) }

Passo 3 "Consulta global (3 fragmentos em paralelo)"
$g = Get-Api "$API2/contas"
foreach ($f in $g.fragmentos) { Write-Host ("    {0} {1,-7} {2} contas" -f $f.no_bd, $f.estado, @($f.contas).Count) }

Passo 4 "Autonomia local: db-eu recusa uma conta da America"
docker exec db-eu psql -U gsc -d banco -c "INSERT INTO contas (id, titular, regiao, saldo) VALUES ('AM-999','Teste','AM',100);"
Captura "captura-15-17-transparencia-autonomia.png"

Passo 5 "Falha de um fragmento (db-am)"
docker stop db-am | Out-Null
$g = Get-Api "$API1/contas"
foreach ($f in $g.fragmentos) { Write-Host ("    {0} {1,-7} {2}" -f $f.no_bd, $f.estado, $f.erro) }
Captura "captura-18-falha-fragmento.png"
docker start db-am | Out-Null; EsperarSaudavel "db-am"; Ok "db-am religado"
