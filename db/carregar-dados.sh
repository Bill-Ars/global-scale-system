#!/bin/sh
# ============================================================
# Corre na 1.ª inicialização de cada nó de BD (docker-entrypoint-initdb.d).
# Com BANCO_VAZIO=1 o banco arranca SEM contas (só a estrutura).
# ============================================================
set -e
if [ "$BANCO_VAZIO" = "1" ]; then
  echo "[init] BANCO_VAZIO=1 -> fragmento criado sem contas"
else
  echo "[init] a carregar dados de demonstração"
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /dados/02-dados-demo.sql
fi
