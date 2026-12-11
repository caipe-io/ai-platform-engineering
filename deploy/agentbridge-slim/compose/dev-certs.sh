#!/bin/sh
# Creates a throwaway CA and a certificate for the local SLIM node.
# Development only: production certificates come from your issuer (for example cert-manager).
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/certs"
mkdir -p "$dir"
cd "$dir"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 \
  -subj "/CN=caipe-slim-dev-ca" -keyout ca.key -out ca.crt
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj "/CN=slim-node" -keyout tls.key -out tls.csr
printf 'subjectAltName=DNS:slim-node,DNS:localhost\nextendedKeyUsage=serverAuth\n' > tls.ext
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile tls.ext -out tls.crt
rm -f tls.csr tls.ext ca.srl ca.key
# Readable by the node container's user; acceptable only for this throwaway dev key.
chmod 0644 ca.crt tls.crt tls.key
echo "Wrote $dir/ca.crt, tls.crt and tls.key"
