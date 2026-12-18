# Despliegue: Documentos del personal (panel admin) + APK 1.3

## Backend y panel /admin/ — DESPLEGADOS el 2026-12-18

- Backend: se reemplazó solo dist/routes/guardDocuments.js (filtros rol/q en /admin/list y
  rutas nuevas /admin/people y /admin/user/:userId, solo rol admin). Antes de instalar, el archivo
  de producción era idéntico al de deploy/mis-documentos.
- Panel: https://admin.jlbservicios.com/admin/ (build con --base=/admin/). El panel de la raíz no se tocó.
- Respaldo (backend + carpeta admin/): /home/jlbsapi/jlbs-backups/documentos-admin-20261218-223901/
- instalar.sh se corre como root: respalda, instala, verifica y revierte solo si algo falla.

### Revertir (como root)

    B=/home/jlbsapi/jlbs-backups/documentos-admin-20261218-223901
    cat $B/guardDocuments.js > /home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion/dist/routes/guardDocuments.js
    cp -a $B/admin/. /home/jlbsadmin/htdocs/admin.jlbservicios.com/admin/
    sudo -u jlbsapi -H bash -c 'source ~/.nvm/nvm.sh; pm2 restart jlbs-api'

## APK 1.3 (versionCode 4) — COMPILADO, SIN PUBLICAR

- deploy/apk/JLBS-Seguridad-1.3-debug.apk, misma llave debug que 1.1 y 1.2 (se instala encima).
- Cambio visible: los supervisores también ven "Mis documentos".
