# BLOCO 0 - Rede, DNS e falha de um no de aplicacao
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 0 - REDE, DNS E NOS"

Passo 1 "Nos em execucao"
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

Passo 2 "Identidade dos nos de API (/info)"
Json (Get-Api "$API1/info"); Json (Get-Api "$API2/info")

Passo 3 "Comunicacao entre nos por nome (/peers)"
Json (Get-Api "$API1/peers")

Passo 4 "DNS interno do Docker"
docker exec api-1 nslookup api-2
docker exec api-1 nslookup db-eu

Passo 5 "Conectividade (ping)"
docker exec api-1 ping -c 3 api-2
Captura "captura-01-06-rede-dns.png"

Passo 6 "Simular falha: parar api-2"
docker stop api-2 | Out-Null
$p = Get-Api "$API1/peers"
foreach ($x in $p.peers) { Write-Host ("    {0,-12} {1} {2}" -f $x.peer, $x.estado, $x.erro) }
Captura "captura-07-falha-api2.png"
docker start api-2 | Out-Null; Ok "api-2 religado"
