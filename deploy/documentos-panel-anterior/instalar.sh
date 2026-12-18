#!/bin/bash
# Agrega "Documentos" al panel anterior (raiz de admin.jlbservicios.com). Correr como root.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
WEB=/home/jlbsadmin/htdocs/admin.jlbservicios.com
URL=https://admin.jlbservicios.com
B=/home/jlbsadmin/panel-backup-$(date +%Y%m%d-%H%M%S)
(cd "$HERE/payload" && md5sum -c --quiet ../payload.md5) || { echo "ALTO: paquete alterado"; exit 1; }
[ "$(grep -c 'index-Dr_zZkEZ-op\.js' "$WEB/index.html")" = 1 ] || { echo "ALTO: index.html no es el esperado. No se cambio nada."; exit 2; }
(cd "$WEB/assets" && md5sum -c --quiet "$HERE/origen.md5") || { echo "ALTO: el panel en produccion cambio. No se cambio nada."; exit 2; }
mkdir -p "$B"; cp -a "$WEB/index.html" "$B/"; echo "Copia: $B"
OWN=$(stat -c '%U:%G' "$WEB/index.html")
# archivos nuevos (no pisan ninguno existente)
cp -r "$HERE/payload/assets/." "$WEB/assets/"
mkdir -p "$WEB/documentos-panel"; cp -r "$HERE/payload/documentos-panel/." "$WEB/documentos-panel/"
chown -R "$OWN" "$WEB/documentos-panel" "$WEB"/assets/*-op2.js
find "$WEB/documentos-panel" -type d -exec chmod 755 {} +; find "$WEB/documentos-panel" -type f -exec chmod 644 {} +; chmod 644 "$WEB"/assets/*-op2.js
(cd "$HERE/payload" && find . -type f | sed 's#^\./##') | while read -r f; do
  u="$f"; [ "$f" = documentos-panel/index.html ] && u=documentos-panel/
  c=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$URL/$u"); [ "$c" = 200 ] || { echo "ALTO: $u -> $c. El panel sigue como estaba."; exit 3; }
done
# activar al final
sed -i 's/index-Dr_zZkEZ-op\.js/index-Dr_zZkEZ-op2.js/' "$WEB/index.html"
if ! curl -s -m 20 "$URL/" | grep -q 'index-Dr_zZkEZ-op2\.js'; then cat "$B/index.html" > "$WEB/index.html"; echo "FALLO: revertido"; exit 4; fi
echo "OK panel actualizado"
