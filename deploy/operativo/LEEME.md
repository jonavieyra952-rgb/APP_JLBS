# Despliegue: Operativos + campo ÁREA

## Backend — DESPLEGADO el 2026-11-30

- Producción: /home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion (solo dist/, pm2 "jlbs-api").
- Archivos reemplazados en dist/: routes/operativo.js (nuevo), routes/admin.js, routes/auth.js,
  server.js, verificationMailer.js, middleware/authMiddleware.js.
- Antes de instalar se comparó cada archivo contra producción (diff -bw): todas las diferencias
  eran solo de operativos/área; no se perdió ningún parche hecho directo en el servidor.
- Migración automática al arrancar: enum role admite 'operativo' (usuarios y usuario_consecutivos)
  y se creó la columna usuarios.area VARCHAR(120) NULL.
- Respaldo: /home/jlbsapi/jlbs-backups/operativo-20261130-174010/
- Staging (paquete + instalar.sh): /home/jlbsapi/op-staging-20261130-173913/
- Verificado: /api/operativo/status -> 401, /api/ping -> 200, /api/guard-documents -> 401,
  /api/admin/users -> 401.

### Revertir backend (como root)

    B=/home/jlbsapi/jlbs-backups/operativo-20261130-174010
    cd /home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion
    for f in routes/admin.js routes/auth.js server.js verificationMailer.js middleware/authMiddleware.js; do cp -a $B/$f dist/$f; done
    rm -f dist/routes/operativo.js
    sudo -u jlbsapi -H bash -c 'source ~/.nvm/nvm.sh; pm2 restart jlbs-api'

(La columna usuarios.area y el valor 'operativo' del enum se quedan; no afectan a lo anterior.)

## Panel para crear operativos — DESPLEGADO el 2026-11-30

- URL: https://admin.jlbservicios.com/admin/
- Carpeta: /home/jlbsadmin/htdocs/admin.jlbservicios.com/admin/ (el panel anterior en la raíz no se tocó).
- Es el build web de esta app con base /admin/:
  `MSYS_NO_PATHCONV=1 npx vite build --base=/admin/ --outDir dist-admin-web`
- Revertir: borrar la carpeta admin/.

## APK 1.2 (versionCode 3)

- deploy/apk/JLBS-Seguridad-1.2-debug.apk — firmado con la misma llave debug que la 1.1
  (se instala encima). Compilar con JDK 21 (~/.jdks/jdk-21.0.13+9); el JBR de Android Studio es Java 25
  y Gradle 8.11 no lo soporta.

## Panel anterior (raíz de admin.jlbservicios.com) — PARCHADO el 2026-11-30

El código fuente de este panel se perdió con la PC anterior, así que se parchó el JS compilado
(script: parche-panel-anterior.py, aplicado sobre assets/index-Dr_zZkEZ.js md5 3a58631f...).
Agrega: opción Operativo (crear y editar usuario), campo Área (obligatorio), envío de `area`,
texto "Oper01..." y etiqueta "Operativo" en la tabla de usuarios.

- Archivos nuevos (los originales se conservan): assets/index-Dr_zZkEZ-op.js,
  assets/html2canvas-BnbVZfmf-op.js, assets/index.es-DhH05S4Q-op.js (nombres nuevos porque nginx
  manda los .js con `expires max`).
- index.html apunta a index-Dr_zZkEZ-op.js. Respaldo: /home/jlbsadmin/panel-backup-20261130-174811/

### Revertir (como root)

    cp -a /home/jlbsadmin/panel-backup-20261130-174811/index.html /home/jlbsadmin/htdocs/admin.jlbservicios.com/index.html
