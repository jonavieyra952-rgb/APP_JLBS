# Despliegue: Mis documentos

## Backend: DESPLEGADO el 2026-11-17

- Servidor: VPS Hostinger (hPanel > VPS > "Consola web"), usuario root.
- Backend en producción: /home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion
  - Solo tiene JS compilado (dist/), NO tiene src/. Corre "node dist/server.js".
  - pm2 del usuario jlbsapi (Node vía nvm), proceso "jlbs-api".
- Se instaló dist/routes/guardDocuments.js y se agregaron 2 líneas a dist/server.js.
- Respaldo: /home/jlbsapi/jlbs-backups/mis-documentos-20261117-154820/
- Verificado: /api/guard-documents -> 401, /api/ping -> 200, /api/health -> 200.

Archivos de esta carpeta = lo que se instaló (instalar.sh se corre con
`sudo -u jlbsapi -H bash instalar.sh`; revierte solo si algo falla).

### Revertir (como root)

    B=/home/jlbsapi/jlbs-backups/mis-documentos-20261117-154820
    cd /home/jlbsapi/htdocs/api.jlbservicios.com/backend-produccion
    cp -a $B/server.js dist/server.js && rm -f dist/routes/guardDocuments.js
    sudo -u jlbsapi -H bash -c 'source ~/.nvm/nvm.sh; pm2 restart jlbs-api'

## App Android (APK): PENDIENTE

En la PC con Android Studio:
1. Abrir la carpeta android/ (o `npx cap open android`).
2. Build > Generate Signed App Bundle or APK > APK > release.
3. Usar el MISMO keystore de la versión que ya tienen los guardias.
4. Versión 1.1 (versionCode 2). Instalar el APK en los celulares.
