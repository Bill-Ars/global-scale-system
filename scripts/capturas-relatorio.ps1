# ============================================================
# capturas-relatorio.ps1 — evidências que faltam ao relatório
#   relógios dos nós (sincronização), escrita CONCORRENTE no NFS,
#   rede gsc-net, estado das BD e do orquestrador.
# Resultado: capturas\relatorio-evidencias.txt
# Uso:  .\scripts\capturas-relatorio.ps1
# ============================================================
$ErrorActionPreference = "Continue"
Set-Location (Split-Path $PSScriptRoot -Parent)
$saida = "capturas\relatorio-evidencias.txt"
Start-Transcript -Path $saida -Force | Out-Null

function Titulo($t) { Write-Host ""; Write-Host "[$t]" -ForegroundColor Cyan }

Titulo "1 Nós em execução"
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

Titulo "2 Rede gsc-net (nome -> IP)"
docker network inspect gsc-net --format "{{range .Containers}}{{.Name}}  {{.IPv4Address}}{{println}}{{end}}"

Titulo "3 Sincronização de relógios (UTC em cada nó, lido no mesmo instante)"
Write-Host ("    anfitrião Windows : " + (Get-Date).ToUniversalTime().ToString("HH:mm:ss.fff"))
$nos = docker ps --format "{{.Names}}"
foreach ($n in $nos) {
  $h = docker exec $n date -u +%H:%M:%S 2>$null
  $k = docker exec $n uname -r 2>$null
  Write-Host ("    {0,-13} {1}   kernel {2}" -f $n, $h, $k)
}
Write-Host "    Serviço de tempo do Windows (NTP):"
w32tm /query /status 2>&1 | Select-String "Source|Fonte|Last Successful|Última|Stratum|Estrato" | ForEach-Object { "      " + $_.Line.Trim() }

Titulo "4 DFS (NFSv4): montagem nos dois nós de API"
docker exec api-1 sh -c 'mount | grep /audit'
docker exec api-2 sh -c 'mount | grep /audit'

Titulo "5 Escrita CONCORRENTE: api-1 e api-2 escrevem 500 linhas cada, ao mesmo tempo, no mesmo ficheiro"
docker exec api-1 sh -c 'rm -f /audit/teste-concorrencia.log'
$j1 = Start-Job { docker exec api-1 sh -c 'i=0; while [ $i -lt 500 ]; do echo api-1 linha-$i >> /audit/teste-concorrencia.log; i=$((i+1)); done' }
$j2 = Start-Job { docker exec api-2 sh -c 'i=0; while [ $i -lt 500 ]; do echo api-2 linha-$i >> /audit/teste-concorrencia.log; i=$((i+1)); done' }
Wait-Job $j1, $j2 | Out-Null; Remove-Job $j1, $j2
$total = docker exec api-2 sh -c 'wc -l < /audit/teste-concorrencia.log'
$de1   = docker exec api-2 sh -c 'grep -c ^api-1 /audit/teste-concorrencia.log'
$de2   = docker exec api-1 sh -c 'grep -c ^api-2 /audit/teste-concorrencia.log'
$mal   = docker exec api-1 sh -c 'grep -v -c -E ^api-[12].linha-[0-9]+$ /audit/teste-concorrencia.log'
Write-Host "    total de linhas (lido no api-2): $total   (esperado 1000)"
Write-Host "    linhas do api-1: $de1   linhas do api-2: $de2"
Write-Host "    linhas corrompidas/misturadas: $mal   (esperado 0)"
Write-Host "    primeiras linhas (intercaladas = escrita simultânea):"
docker exec api-1 sh -c 'head -8 /audit/teste-concorrencia.log' | ForEach-Object { "      $_" }

Titulo "6 Ficheiros partilhados no NFS (vistos pelos dois nós)"
docker exec api-1 sh -c 'ls -la /audit | head -20'

Titulo "7 Bases de dados (papel, contas, saldo)"
docker exec api-1 node testar-bd.js

Titulo "8 Orquestrador (simulação de falhas pela consola)"
docker logs orquestrador --tail 5 2>&1

Stop-Transcript | Out-Null
Write-Host ""; Write-Host "FIM. Resultado em $saida" -ForegroundColor Green
