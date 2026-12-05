# BLOCO 1 - Sistema de Ficheiros Distribuido (NFS)
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 1 - DFS (NFS)"

Passo 1 "api-1 ESCREVE no log partilhado"
$hora = Get-Date -Format "HH:mm:ss"
Json (Post-Api "$API1/audit" "{`"evento`":`"TESTE_DFS`",`"mensagem`":`"Escrito pelo api-1 as $hora`"}")

Passo 2 "api-2 LE o mesmo ficheiro (outra maquina)"
$r = Get-Api "$API2/audit"
$r.registos | Select-Object -Last 3 | Format-Table hora, no, evento, mensagem -AutoSize

Passo 3 "O ficheiro esta fisicamente no servidor NFS"
docker exec nfs-server sh -c "ls -l /exports; tail -3 /exports/auditoria.log"

Passo 4 "Montagem NFSv4 dentro do api-1"
docker exec api-1 sh -c "grep nfs /proc/mounts"
Captura "captura-08-12-nfs.png"
