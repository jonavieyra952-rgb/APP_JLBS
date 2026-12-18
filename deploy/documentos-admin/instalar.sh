#!/bin/bash
# Instala Documentos del personal (backend + panel /admin/). Correr como root.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP=/home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion
WEB=/home/jlbsadmin/htdocs/admin.jlbservicios.com/admin
F=$APP/dist/routes/guardDocuments.js
OLD_MD5=ca433c4e6a8445c48487aef5354295b0
NEW_MD5=ef8f0c18d2f1e122807f9d0b3280859b
TS=$(date +%Y%m%d-%H%M%S)
B=/home/jlbsapi/jlbs-backups/documentos-admin-$TS

[ "$(md5sum < "$HERE/guardDocuments.js" | cut -d' ' -f1)" = "$NEW_MD5" ] || { echo "ALTO: paquete incompleto o alterado"; exit 1; }
tar -tzf "$HERE/panel-admin-web.tgz" >/dev/null
[ -f "$WEB/index.html" ] || { echo "ALTO: no existe $WEB/index.html"; exit 1; }
if [ "$(tr -d '\r' < "$F" | md5sum | cut -d' ' -f1)" != "$OLD_MD5" ]; then
  echo "ALTO: produccion difiere de lo ultimo instalado. No se cambio nada. Diferencias:"
  diff -bw "$F" "$HERE/guardDocuments.js" | head -80 || true
  exit 2
fi

mkdir -p "$B"
cp -a "$F" "$B/guardDocuments.js"
cp -a "$WEB" "$B/admin"
echo "Respaldo: $B"

pm2r() { sudo -u jlbsapi -H bash -c 'source ~/.nvm/nvm.sh; pm2 restart jlbs-api >/dev/null'; }
code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" || true; }
ping_ok() { for _ in $(seq 30); do [ "$(code https://api.jlbservicios.com/api/ping)" = 200 ] && return 0; sleep 1; done; return 1; }
revert() { echo "FALLO: revirtiendo"; cat "$B/guardDocuments.js" > "$F"; cp -a "$B/admin/." "$WEB/"; pm2r; ping_ok && echo "Revertido, API arriba" || echo "REVISAR: la API no responde"; exit 1; }
trap revert ERR

cat "$HERE/guardDocuments.js" > "$F"
sudo -u jlbsapi -H bash -c "source ~/.nvm/nvm.sh; node --check '$F'"
pm2r
sleep 2
ping_ok
[ "$(code https://api.jlbservicios.com/api/guard-documents/admin/people)" = 401 ]

OWN=$(stat -c '%U:%G' "$WEB/index.html")
tar -xzf "$HERE/panel-admin-web.tgz" -C "$WEB" --no-same-owner
chown -R "$OWN" "$WEB"
find "$WEB" -type d -exec chmod 755 {} + ; find "$WEB" -type f -exec chmod 644 {} +
JS=$(grep -o 'assets/index-[^"]*\.js' "$WEB/index.html" | head -1)
[ "$(code "https://admin.jlbservicios.com/admin/$JS")" = 200 ]
trap - ERR
echo "OK backend y panel instalados ($JS)"
