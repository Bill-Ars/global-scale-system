#!/bin/sh
# ============================================================
# Arranque de um nó PostgreSQL do Global-Scale-System — PRIMÁRIO ou RÉPLICA
#   MODO=primario : arranque normal (cria a base na 1ª vez com os scripts de init)
#   MODO=replica  : na 1ª vez copia os dados do nó $ORIGEM (pg_basebackup, por TLS)
#                   e fica em "hot standby", a receber o WAL em tempo real
# Depois de existirem dados, é a pasta de dados que manda: uma réplica tem o ficheiro
# standby.signal; uma réplica promovida (failover) passa a primária e fica primária.
# ============================================================
set -e
mkdir -p /var/lib/postgresql/ssl
cp /tls/server.crt /tls/server.key /var/lib/postgresql/ssl/
chown -R postgres:postgres /var/lib/postgresql/ssl
chmod 600 /var/lib/postgresql/ssl/server.key

# Reposição pedida pela consola (orquestrador): este nó ficou VEDADO depois de um failover.
# O marcador diz de que primário copiar; apagam-se os dados antigos e o nó volta como RÉPLICA.
if [ -f "$PGDATA/repor-de" ]; then
  ORIGEM="$(cat "$PGDATA/repor-de" | tr -d '[:space:]')"; MODO=replica
  echo "[$(hostname)] REPOSIÇÃO: dados antigos apagados; a copiar de $ORIGEM"
  find "$PGDATA" -mindepth 1 -delete
fi

if [ "$MODO" = "replica" ] && [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[$(hostname)] RÉPLICA: a copiar os dados de $ORIGEM (pg_basebackup por TLS)..."
  mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
  until su-exec postgres env PGPASSWORD="$POSTGRES_PASSWORD" pg_basebackup -R -X stream -D "$PGDATA" \
        -d "host=$ORIGEM user=$POSTGRES_USER dbname=replication sslmode=verify-full sslrootcert=/tls/ca.crt application_name=$(hostname)"; do
    echo "[$(hostname)] $ORIGEM ainda não está pronto; nova tentativa em 3 s"
    rm -rf "$PGDATA"/* ; sleep 3
  done
  echo "[$(hostname)] cópia concluída: a arrancar em modo réplica (hot standby)"
fi

exec docker-entrypoint.sh postgres \
  -c max_prepared_transactions=20 \
  -c wal_keep_size=512MB \
  -c hot_standby=on \
  -c ssl=on \
  -c ssl_cert_file=/var/lib/postgresql/ssl/server.crt \
  -c ssl_key_file=/var/lib/postgresql/ssl/server.key \
  -c hba_file=/etc/postgresql/pg_hba.conf
