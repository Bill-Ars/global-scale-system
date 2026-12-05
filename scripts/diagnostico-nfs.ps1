# ============================================================
# Diagnóstico: porque é que a API está lenta? (NFS, ficheiros acumulados, memória)
# Uso: .\scripts\diagnostico-nfs.ps1
# ============================================================
Write-Host "`n[1] Tempo de resposta do NFS visto pela api-1" -ForegroundColor Cyan
docker exec api-1 sh -c 'time ls /audit > /dev/null'

Write-Host "`n[2] Ficheiros acumulados no NFS" -ForegroundColor Cyan
docker exec api-1 sh -c 'for d in fila/concluidas fila/pendentes fila/em-curso nonces cache codigos; do printf "%-18s %s\n" "$d" "$(ls /audit/$d 2>/dev/null | wc -l)"; done; ls -la /audit/*.log /audit/*.json 2>/dev/null'

Write-Host "`n[3] A api-1 consegue falar com as BD de Africa?" -ForegroundColor Cyan
docker exec api-1 sh -c 'for h in db-af db-af-rep db-eu db-eu-rep; do printf "%-10s " $h; timeout 3 nc -z -w 2 $h 5432 && echo "porta 5432 aberta" || echo "SEM LIGACAO"; done'

Write-Host "`n[4] CPU e memoria de cada contentor" -ForegroundColor Cyan
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"

Write-Host "`n[5] Ultimas linhas da api-1" -ForegroundColor Cyan
docker logs api-1 --tail 25 2>&1
