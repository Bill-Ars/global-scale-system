#!/bin/sh
# ============================================================
# Volta a emitir os certificados das 3 regiões de BD, agora válidos para os 2 nós
# de cada região (primário e réplica): SAN = db-xx, db-xx-rep e os 2 IPs.
# Assinados pela CA do projecto (certs/ca.key). Os outros certificados não mudam.
# Uso (dentro de um contentor): sh emitir-certs-bd.sh /c
# ============================================================
set -e
D="${1:-/c}"
command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null
T="$(mktemp -d)"; cd "$D"
for par in eu:31:34 am:32:35 af:33:36; do
  r=${par%%:*}; resto=${par#*:}; ip1=${resto%%:*}; ip2=${resto##*:}
  cat > "$T/$r.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:db-$r,DNS:db-$r-rep,DNS:localhost,IP:127.0.0.1,IP:172.28.0.$ip1,IP:172.28.0.$ip2
EXT
  openssl req -newkey rsa:2048 -nodes -keyout "db-$r.key" -out "$T/$r.csr" -subj "/C=MZ/O=Global Scale Corporation/CN=db-$r" 2>/dev/null
  openssl x509 -req -in "$T/$r.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -CAserial "$T/ca.srl" -days 365 -sha256 -extfile "$T/$r.ext" -out "db-$r.crt" 2>/dev/null
  chmod 644 "db-$r.crt" "db-$r.key"
  echo "  db-$r: $(openssl x509 -in db-$r.crt -noout -ext subjectAltName 2>/dev/null | tail -1 | sed 's/^ *//')"
done
rm -rf "$T"
