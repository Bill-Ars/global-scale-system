#!/bin/sh
# ============================================================
# Volta a emitir SÓ o certificado do gateway, assinado pela CA do projecto,
# acrescentando o IP do PC na rede local (para os telemóveis abrirem o
# Internet Banking sem aviso de segurança). Os outros certificados não mudam.
# Uso (dentro de um contentor): sh emitir-gateway.sh <IP_DO_PC> [pasta_certs]
# ============================================================
set -e
IP="$1"; D="${2:-/c}"
[ -n "$IP" ] || { echo "falta o IP"; exit 1; }
command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null
T="$(mktemp -d)"; cd "$D"
cat > "$T/gw.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:gateway,DNS:localhost,IP:127.0.0.1,IP:172.28.0.10,IP:$IP
EXT
openssl req -newkey rsa:2048 -nodes -keyout gateway.key -out "$T/gw.csr" -subj "/C=MZ/O=Global Scale Corporation/CN=gateway" 2>/dev/null
openssl x509 -req -in "$T/gw.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -CAserial "$T/ca.srl" -days 365 -sha256 -extfile "$T/gw.ext" -out gateway.crt 2>/dev/null
chmod 644 gateway.crt gateway.key
rm -rf "$T"
echo "  certificado do gateway emitido com o IP $IP"
openssl x509 -in gateway.crt -noout -ext subjectAltName 2>/dev/null | tail -1
