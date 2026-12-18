# Despliegue: "Documentos" en el panel anterior (raíz de admin.jlbservicios.com) — 2026-12-18

Este es el panel que usa el administrador todos los días. Su código fuente se perdió, así que se parcha
el JS compilado (parche-panel-documentos.py, aplicado sobre los archivos *-op.js del 2026-11-30).

- Menú Personal > Documentos. Muestra en un iframe /documentos-panel/ y le pasa la sesión por postMessage.
- /documentos-panel/ es el mismo componente de la app (src/components/AdminDocumentsView.tsx):
  `npx vite build -c vite.documentos.config.ts` -> dist-documentos-panel/
- Archivos nuevos: assets/*-op2.js y documentos-panel/. Los *-op.js anteriores se conservan.
- Respaldo: /home/jlbsadmin/panel-backup-20261218-224807/index.html
- Paquete instalado: deploy/documentos-panel-anterior.tgz

### Revertir (como root)

    cp -a /home/jlbsadmin/panel-backup-20261218-224807/index.html /home/jlbsadmin/htdocs/admin.jlbservicios.com/index.html
