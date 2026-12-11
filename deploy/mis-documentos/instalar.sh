#!/usr/bin/env bash
# Corre como jlbsapi dentro de backend-produccion.
set -o pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="/home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion"
cd "$APP" || exit 1
source ~/.nvm/nvm.sh >/dev/null
STAMP="$(date +%Y%m%d-%H%M%S)"; BK="$HOME/jlbs-backups/mis-documentos-$STAMP"
mkdir -p "$BK"; cp -a dist/server.js "$BK/server.js"
[ -f dist/routes/guardDocuments.js ] && cp -a dist/routes/guardDocuments.js "$BK/"
echo "RESPALDO: $BK"

restore() {
  echo "FALLO: $1 -> restaurando"
  cp -a "$BK/server.js" dist/server.js
  if [ -f "$BK/guardDocuments.js" ]; then cp -a "$BK/guardDocuments.js" dist/routes/; else rm -f dist/routes/guardDocuments.js; fi
  [ "${RESTARTED:-0}" = 1 ] && pm2 restart jlbs-api >/dev/null && echo "jlbs-api reiniciado con la version anterior"
  echo "RESULTADO: REVERTIDO"; exit 1
}

[ -d node_modules/multer ] || restore "falta multer"
grep -q "requireRole" dist/middleware/authMiddleware.js || restore "authMiddleware sin requireRole"
cp "$HERE/guardDocuments.js" dist/routes/guardDocuments.js || restore "copia"
node "$HERE/patch-dist.cjs" dist/server.js || restore "parche"
node --check dist/server.js || restore "sintaxis server.js"
node -e 'require("./dist/routes/guardDocuments.js")' || restore "carga del modulo"
mkdir -p private_uploads/documentos_guardia && chmod 700 private_uploads private_uploads/documentos_guardia

RESTARTED=1; pm2 restart jlbs-api --update-env >/dev/null || restore "pm2 restart"
PORT="$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2 | tr -d '\r')"; PORT="${PORT:-3000}"
CODE=000; for i in $(seq 1 15); do sleep 1; CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/guard-documents")"; [ "$CODE" = 401 ] && break; done
PING="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/ping")"
[ "$CODE" = 401 ] && [ "$PING" = 200 ] || restore "verificacion (docs=$CODE ping=$PING)"
echo "RESULTADO: OK docs=$CODE ping=$PING"
