import { Router } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import PDFDocument from "pdfkit";
import { pool } from "../db";
import { requireAuth, requireRole } from "../middleware/authMiddleware";
import type { AuthRequest } from "../middleware/authMiddleware";
import {
  sendGuardEntryNotification,
  sendGuardExitNotification,
  sendGuardNoveltyNotification
} from "../mailer";
import { io } from "../server";

const router = Router();

/*
 * Evita dos fichajes simultáneos del mismo guardia dentro de este proceso
 * (por ejemplo, doble toque muy rápido o dos peticiones concurrentes).
 */
const punchUsersInFlight = new Set<number>();

const JORNADAS_VALIDAS = ["12x12", "24x24", "48x48"];
const TURNOS_VALIDOS = ["Matutino", "Nocturno", "12x12", "24x24", "48x48"];

const fichajesUploadDir = path.join(process.cwd(), "uploads", "fichajes");
const firmasTurnoDir = path.join(process.cwd(), "uploads", "firmas_turno");
const novedadesUploadDir = path.join(process.cwd(), "uploads", "novedades");
const reportesTurnoDir = path.join(process.cwd(), "uploads", "reportes_turno");
const templatesDir = path.join(process.cwd(), "assets", "templates");
const membreteCartaPath = path.join(templatesDir, "membrete-carta.jpg");

fs.mkdirSync(fichajesUploadDir, { recursive: true });
fs.mkdirSync(firmasTurnoDir, { recursive: true });
fs.mkdirSync(novedadesUploadDir, { recursive: true });
fs.mkdirSync(reportesTurnoDir, { recursive: true });
fs.mkdirSync(templatesDir, { recursive: true });

const fichajesStorage = multer.diskStorage({
  destination: (_req, file, cb) => {
    if (file.fieldname === "firma") {
      cb(null, firmasTurnoDir);
      return;
    }

    cb(null, fichajesUploadDir);
  },
  filename: (req, file, cb) => {
    const userId = (req as any).user?.id || "user";
    const defaultExt = file.fieldname === "firma" ? ".png" : ".jpg";
    const ext = path.extname(file.originalname || "") || defaultExt;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");

    if (file.fieldname === "firma") {
      cb(null, `firma-turno-${userId}-${stamp}${ext}`);
      return;
    }

    cb(null, `fichaje-${userId}-${stamp}${ext}`);
  },
});

const novedadesStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, novedadesUploadDir),
  filename: (req, file, cb) => {
    const userId = (req as any).user?.id || "user";
    const ext = path.extname(file.originalname || "") || ".jpg";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    cb(null, `novedad-${userId}-${stamp}-${Math.round(Math.random() * 9999)}${ext}`);
  },
});

const imageFileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  if (file.mimetype.startsWith("image/")) cb(null, true);
  else cb(new Error("Solo se permiten imágenes"));
};

const uploadFichaje = multer({
  storage: fichajesStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: imageFileFilter,
});

const uploadNovedades = multer({
  storage: novedadesStorage,
  limits: { fileSize: 8 * 1024 * 1024, files: 6 },
  fileFilter: imageFileFilter,
});

function safeUnlink(filePath?: string) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function safeUnlinkMany(files?: Express.Multer.File[]) {
  if (!files?.length) return;
  files.forEach((file) => safeUnlink(file.path));
}

function getUploadedFiles(req: any): Express.Multer.File[] {
  if (Array.isArray(req.files)) return req.files;
  if (req.file) return [req.file];
  return [];
}

function normalizeTurno(value: any) {
  return String(value || "").trim();
}

function normalizeServicio(value: any) {
  return String(value || "").trim();
}

function normalizeClientUuid(value: unknown) {
  const normalized = String(value || "").trim();
  return normalized ? normalized.slice(0, 64) : null;
}

function normalizeTrackingDeviceId(
  value: unknown
) {
  const normalized = String(value || "").trim();
  return normalized
    ? normalized.slice(0, 80)
    : null;
}

const CLIENT_EVENT_MAX_FUTURE_MS = 5 * 60 * 1000;
const CLIENT_EVENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function resolveClientEventDate(value: unknown) {
  const serverNow = new Date();
  const raw = String(value || "").trim();

  if (!raw) return serverNow;

  const parsed = new Date(raw);
  const timestamp = parsed.getTime();

  if (!Number.isFinite(timestamp)) {
    return serverNow;
  }

  const delta = timestamp - serverNow.getTime();

  /*
   * Permitimos conservar la hora real de un registro realizado sin Internet,
   * pero descartamos relojes claramente fuera de rango.
   */
  if (
    delta > CLIENT_EVENT_MAX_FUTURE_MS ||
    delta < -CLIENT_EVENT_MAX_AGE_MS
  ) {
    return serverNow;
  }

  return parsed;
}

function formatMexicoDateKey(value: Date) {
  const parts = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);

  const year = parts.find((part) => part.type === "year")?.value || "";
  const month = parts.find((part) => part.type === "month")?.value || "";
  const day = parts.find((part) => part.type === "day")?.value || "";

  return year && month && day
    ? `${year}-${month}-${day}`
    : value.toISOString().slice(0, 10);
}

function normalizeJornada(value: any, turno: string) {
  const raw = String(value || "").trim();

  if (JORNADAS_VALIDAS.includes(raw)) return raw;

  if (JORNADAS_VALIDAS.includes(turno)) return turno;

  return "";
}

type TipoNovedad = "entrada" | "turno" | "salida";

function normalizeTipoNovedad(value: any): TipoNovedad | null {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();

  if (
    normalized === "entrada" ||
    normalized === "turno" ||
    normalized === "salida"
  ) {
    return normalized;
  }

  return null;
}

function getDateTimestamp(value: any) {
  const date = value ? new Date(value) : null;

  if (!date || Number.isNaN(date.getTime())) {
    return null;
  }

  return date.getTime();
}

function classifyTurnNovelties<
  T extends {
    id: number;
    tipo_novedad?: string | null;
    creado_en: Date | string;
  }
>(
  rows: T[],
  entradaHora: Date | string,
  salidaHora: Date | string
) {
  const sorted = [...rows].sort((a, b) => {
    const aTime = getDateTimestamp(a.creado_en) || 0;
    const bTime = getDateTimestamp(b.creado_en) || 0;

    return aTime - bTime;
  });

  let entradaNovedad =
    sorted.find(
      (item) =>
        String(item.tipo_novedad || "").toLowerCase() ===
        "entrada"
    ) || null;

  let salidaNovedad =
    [...sorted]
      .reverse()
      .find(
        (item) =>
          String(item.tipo_novedad || "").toLowerCase() ===
          "salida"
      ) || null;

  const usedIds = new Set<number>();

  if (entradaNovedad) {
    usedIds.add(Number(entradaNovedad.id));
  }

  if (salidaNovedad) {
    usedIds.add(Number(salidaNovedad.id));
  }

  const entradaTime = getDateTimestamp(entradaHora);
  const salidaTime = getDateTimestamp(salidaHora);
  const legacyWindowMs = 15 * 60 * 1000;

  if (!entradaNovedad && entradaTime != null) {
    const legacyEntrada = sorted
      .filter((item) => {
        if (usedIds.has(Number(item.id))) return false;

        const tipo = String(
          item.tipo_novedad || "turno"
        ).toLowerCase();

        const createdTime =
          getDateTimestamp(item.creado_en);

        return (
          tipo === "turno" &&
          createdTime != null &&
          createdTime <= entradaTime &&
          entradaTime - createdTime <= legacyWindowMs
        );
      })
      .at(-1);

    if (legacyEntrada) {
      entradaNovedad = legacyEntrada;
      usedIds.add(Number(legacyEntrada.id));
    }
  }

  if (!salidaNovedad && salidaTime != null) {
    const legacySalida = sorted
      .filter((item) => {
        if (usedIds.has(Number(item.id))) return false;

        const tipo = String(
          item.tipo_novedad || "turno"
        ).toLowerCase();

        const createdTime =
          getDateTimestamp(item.creado_en);

        return (
          tipo === "turno" &&
          createdTime != null &&
          createdTime <= salidaTime &&
          salidaTime - createdTime <= legacyWindowMs &&
          (entradaTime == null || createdTime >= entradaTime)
        );
      })
      .at(-1);

    if (legacySalida) {
      salidaNovedad = legacySalida;
      usedIds.add(Number(legacySalida.id));
    }
  }

  const novedadesTurno = sorted.filter((item) => {
    const tipo = String(
      item.tipo_novedad || "turno"
    ).toLowerCase();

    return (
      tipo === "turno" &&
      !usedIds.has(Number(item.id))
    );
  });

  return {
    entradaNovedad,
    salidaNovedad,
    novedadesTurno,
  };
}

function formatPdfDate(value: any) {
  const d = value ? new Date(value) : null;

  if (!d || isNaN(d.getTime())) return "-";

  return d.toLocaleDateString("es-MX", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "2-digit",
  });
}

function formatPdfTime(value: any) {
  const d = value ? new Date(value) : null;

  if (!d || isNaN(d.getTime())) return "-";

  return d.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function resolveUploadPath(url?: string | null) {
  if (!url) return "";

  const cleanUrl = String(url).replace(/^\/+/, "");

  return path.join(process.cwd(), cleanUrl);
}

function addLetterheadBackground(doc: PDFKit.PDFDocument) {
  if (!fs.existsSync(membreteCartaPath)) {
    return;
  }

  try {
    doc.image(membreteCartaPath, 0, 0, {
      width: 612,
      height: 792,
    });
  } catch (err) {
    console.warn("[PDF LETTERHEAD ERROR]", err);
  }
}

const PDF_LAYOUT = {
  pageWidth: 612,
  pageHeight: 792,
  left: 54,
  right: 54,
  top: 112,
  bottom: 704,
};

const PDF_CONTENT_WIDTH =
  PDF_LAYOUT.pageWidth -
  PDF_LAYOUT.left -
  PDF_LAYOUT.right;

function resetContentPosition(doc: PDFKit.PDFDocument) {
  doc.x = PDF_LAYOUT.left;
  doc.y = PDF_LAYOUT.top;
}

function addReportPage(doc: PDFKit.PDFDocument) {
  doc.addPage();
  addLetterheadBackground(doc);
  resetContentPosition(doc);
}

function ensurePdfSpace(
  doc: PDFKit.PDFDocument,
  neededSpace = 80
) {
  if (
    doc.y + neededSpace >
    PDF_LAYOUT.bottom
  ) {
    addReportPage(doc);
  }
}

function addPdfPageTitle(
  doc: PDFKit.PDFDocument,
  title: string,
  subtitle?: string
) {
  doc
    .font("Helvetica-Bold")
    .fontSize(17)
    .fillColor("#0f172a")
    .text(title, PDF_LAYOUT.left, doc.y, {
      width: PDF_CONTENT_WIDTH,
      align: "center",
    });

  if (subtitle) {
    doc
      .moveDown(0.25)
      .font("Helvetica")
      .fontSize(9)
      .fillColor("#64748b")
      .text(subtitle, {
        width: PDF_CONTENT_WIDTH,
        align: "center",
      });
  }

  doc.moveDown(0.55);

  doc
    .moveTo(PDF_LAYOUT.left, doc.y)
    .lineTo(
      PDF_LAYOUT.pageWidth -
        PDF_LAYOUT.right,
      doc.y
    )
    .lineWidth(1.2)
    .strokeColor("#16a9c7")
    .stroke();

  doc.moveDown(1);
}

function addPdfSectionTitle(
  doc: PDFKit.PDFDocument,
  title: string
) {
  ensurePdfSpace(doc, 42);

  doc
    .font("Helvetica-Bold")
    .fontSize(13)
    .fillColor("#0f172a")
    .text(title);

  doc
    .moveTo(PDF_LAYOUT.left, doc.y + 4)
    .lineTo(
      PDF_LAYOUT.pageWidth -
        PDF_LAYOUT.right,
      doc.y + 4
    )
    .lineWidth(0.7)
    .strokeColor("#d8e2e8")
    .stroke();

  doc.moveDown(0.8);
}

function normalizePdfValue(value: any) {
  if (
    value === null ||
    typeof value === "undefined" ||
    value === ""
  ) {
    return "-";
  }

  return String(value);
}

function addPdfInfoGrid(
  doc: PDFKit.PDFDocument,
  items: Array<{
    label: string;
    value: any;
  }>
) {
  if (items.length === 0) return;

  const columns = 2;
  const gap = 14;
  const cardWidth =
    (PDF_CONTENT_WIDTH - gap) / columns;
  const cardHeight = 43;
  const rowGap = 8;
  const rows = Math.ceil(
    items.length / columns
  );
  const requiredHeight =
    rows * cardHeight +
    Math.max(0, rows - 1) * rowGap;

  ensurePdfSpace(
    doc,
    requiredHeight + 8
  );

  const startY = doc.y;

  items.forEach((item, index) => {
    const column = index % columns;
    const row = Math.floor(
      index / columns
    );

    const x =
      PDF_LAYOUT.left +
      column * (cardWidth + gap);

    const y =
      startY +
      row * (cardHeight + rowGap);

    doc
      .roundedRect(
        x,
        y,
        cardWidth,
        cardHeight,
        6
      )
      .lineWidth(0.7)
      .fillAndStroke(
        "#f8fafc",
        "#d8e2e8"
      );

    doc
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .fillColor("#64748b")
      .text(
        item.label.toUpperCase(),
        x + 12,
        y + 9,
        {
          width: cardWidth - 24,
        }
      );

    doc
      .font("Helvetica")
      .fontSize(10.5)
      .fillColor("#0f172a")
      .text(
        normalizePdfValue(item.value),
        x + 12,
        y + 22,
        {
          width: cardWidth - 24,
          height: 18,
          ellipsis: true,
        }
      );
  });

  doc.y =
    startY + requiredHeight;
  doc.x = PDF_LAYOUT.left;
  doc.moveDown(0.7);
}

function addPdfParagraph(
  doc: PDFKit.PDFDocument,
  label: string,
  value: any
) {
  const normalizedValue =
    normalizePdfValue(value);

  const bodyHeight =
    doc.heightOfString(
      normalizedValue,
      {
        width: PDF_CONTENT_WIDTH - 28,
      }
    );

  const boxHeight = Math.max(
    62,
    bodyHeight + 37
  );

  ensurePdfSpace(
    doc,
    boxHeight + 10
  );

  const boxY = doc.y;

  doc
    .roundedRect(
      PDF_LAYOUT.left,
      boxY,
      PDF_CONTENT_WIDTH,
      boxHeight,
      6
    )
    .lineWidth(0.7)
    .fillAndStroke(
      "#f8fafc",
      "#d8e2e8"
    );

  doc
    .font("Helvetica-Bold")
    .fontSize(8)
    .fillColor("#64748b")
    .text(
      label.toUpperCase(),
      PDF_LAYOUT.left + 14,
      boxY + 11,
      {
        width:
          PDF_CONTENT_WIDTH - 28,
      }
    );

  doc
    .font("Helvetica")
    .fontSize(10.5)
    .fillColor("#0f172a")
    .text(
      normalizedValue,
      PDF_LAYOUT.left + 14,
      boxY + 27,
      {
        width:
          PDF_CONTENT_WIDTH - 28,
      }
    );

  doc.y = boxY + boxHeight;
  doc.x = PDF_LAYOUT.left;
  doc.moveDown(0.7);
}

function addLargePdfImage(
  doc: PDFKit.PDFDocument,
  imageUrl?: string | null,
  emptyMessage = "Sin fotografía registrada."
) {
  const localPath =
    resolveUploadPath(imageUrl);

  const boxY = doc.y;
  const availableHeight = Math.max(
    250,
    PDF_LAYOUT.bottom - boxY
  );

  doc
    .roundedRect(
      PDF_LAYOUT.left,
      boxY,
      PDF_CONTENT_WIDTH,
      availableHeight,
      7
    )
    .lineWidth(0.8)
    .fillAndStroke(
      "#f8fafc",
      "#d8e2e8"
    );

  if (
    localPath &&
    fs.existsSync(localPath)
  ) {
    try {
      doc.image(
        localPath,
        PDF_LAYOUT.left + 10,
        boxY + 10,
        {
          fit: [
            PDF_CONTENT_WIDTH - 20,
            availableHeight - 20,
          ],
          align: "center",
          valign: "center",
        }
      );
    } catch (err) {
      console.warn(
        "[PDF IMAGE ERROR]",
        err
      );

      doc
        .font("Helvetica")
        .fontSize(10)
        .fillColor("#64748b")
        .text(
          "No se pudo insertar la fotografía.",
          PDF_LAYOUT.left + 20,
          boxY +
            availableHeight / 2,
          {
            width:
              PDF_CONTENT_WIDTH - 40,
            align: "center",
          }
        );
    }
  } else {
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor("#64748b")
      .text(
        emptyMessage,
        PDF_LAYOUT.left + 20,
        boxY + availableHeight / 2,
        {
          width:
            PDF_CONTENT_WIDTH - 40,
          align: "center",
        }
      );
  }

  doc.y = boxY + availableHeight;
  doc.x = PDF_LAYOUT.left;
}

function addSignaturePdfImage(
  doc: PDFKit.PDFDocument,
  signatureUrl?: string | null
) {
  const localPath = resolveUploadPath(signatureUrl);
  const boxHeight = 215;

  ensurePdfSpace(doc, boxHeight + 30);

  const boxY = doc.y;

  doc
    .roundedRect(
      PDF_LAYOUT.left,
      boxY,
      PDF_CONTENT_WIDTH,
      boxHeight,
      7
    )
    .lineWidth(0.8)
    .fillAndStroke(
      "#ffffff",
      "#d8e2e8"
    );

  if (localPath && fs.existsSync(localPath)) {
    try {
      doc.image(
        localPath,
        PDF_LAYOUT.left + 24,
        boxY + 18,
        {
          fit: [
            PDF_CONTENT_WIDTH - 48,
            boxHeight - 58,
          ],
          align: "center",
          valign: "center",
        }
      );
    } catch (err) {
      console.warn("[PDF SIGNATURE ERROR]", err);

      doc
        .font("Helvetica")
        .fontSize(10)
        .fillColor("#64748b")
        .text(
          "No se pudo insertar la firma del guardia.",
          PDF_LAYOUT.left + 20,
          boxY + boxHeight / 2 - 5,
          {
            width: PDF_CONTENT_WIDTH - 40,
            align: "center",
          }
        );
    }
  } else {
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor("#64748b")
      .text(
        "Sin firma registrada.",
        PDF_LAYOUT.left + 20,
        boxY + boxHeight / 2 - 5,
        {
          width: PDF_CONTENT_WIDTH - 40,
          align: "center",
        }
      );
  }

  doc
    .moveTo(PDF_LAYOUT.left + 95, boxY + boxHeight - 34)
    .lineTo(
      PDF_LAYOUT.pageWidth - PDF_LAYOUT.right - 95,
      boxY + boxHeight - 34
    )
    .lineWidth(0.7)
    .strokeColor("#94a3b8")
    .stroke();

  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor("#64748b")
    .text(
      "Firma del guardia",
      PDF_LAYOUT.left,
      boxY + boxHeight - 25,
      {
        width: PDF_CONTENT_WIDTH,
        align: "center",
      }
    );

  doc.y = boxY + boxHeight;
  doc.x = PDF_LAYOUT.left;
}

async function getUserRole(userId: number) {
  const [rows]: any = await pool.query(
    "SELECT id, role FROM usuarios WHERE id = ? LIMIT 1",
    [userId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function getOpenEntry(userId: number) {
  const [rows]: any = await pool.query(
    `SELECT
       id,
       tipo,
       hora,
       turno,
       lugar_trabajo,
       jornada
     FROM fichajes
     WHERE user_id = ?
     ORDER BY hora DESC
     LIMIT 1`,
    [userId]
  );

  const lastPunch = rows.length > 0 ? rows[0] : null;
  const lastTipo = lastPunch ? String(lastPunch.tipo).toUpperCase() : null;

  if (lastTipo === "IN") return lastPunch;

  return null;
}

async function generateTurnReportPDF(params: {
  userId: number;
  entradaId: number;
  salidaId: number;
  firmaUrl?: string | null;
}) {
  const {
    userId,
    entradaId,
    salidaId,
    firmaUrl: requestedFirmaUrl = null,
  } = params;

  const [existingRows]: any =
    await pool.query(
      `SELECT
         id,
         pdf_url,
         firma_url
       FROM reportes_turno
       WHERE user_id = ?
         AND fichaje_entrada_id = ?
         AND fichaje_salida_id = ?
       LIMIT 1`,
      [userId, entradaId, salidaId]
    );

  const existingReport =
    existingRows.length > 0
      ? existingRows[0]
      : null;

  const reportFirmaUrl =
    requestedFirmaUrl ||
    existingReport?.firma_url ||
    null;

  const [userRows]: any =
    await pool.query(
      `SELECT
         id,
         nombre,
         email,
         role
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

  const [entradaRows]: any =
    await pool.query(
      `SELECT
         id,
         user_id,
         tipo,
         turno,
         lugar_trabajo,
         lugar_trabajo AS servicio,
         jornada,
         fecha,
         hora,
         lat,
         lng,
         foto_url,
         novedades
       FROM fichajes
       WHERE id = ?
         AND user_id = ?
         AND tipo = 'IN'
       LIMIT 1`,
      [entradaId, userId]
    );

  const [salidaRows]: any =
    await pool.query(
      `SELECT
         id,
         user_id,
         tipo,
         turno,
         lugar_trabajo,
         lugar_trabajo AS servicio,
         jornada,
         fecha,
         hora,
         lat,
         lng,
         foto_url,
         novedades
       FROM fichajes
       WHERE id = ?
         AND user_id = ?
         AND tipo = 'OUT'
       LIMIT 1`,
      [salidaId, userId]
    );

  if (
    userRows.length === 0 ||
    entradaRows.length === 0 ||
    salidaRows.length === 0
  ) {
    throw new Error(
      "No se encontraron datos completos para generar el reporte."
    );
  }

  const user = userRows[0];
  const entrada = entradaRows[0];
  const salida = salidaRows[0];

  const [novedadRows]: any =
    await pool.query(
      `SELECT
         gn.id,
         gn.user_id,
         gn.fichaje_entrada_id,
         gn.servicio,
         gn.turno,
         gn.jornada,
         gn.tipo_novedad,
         gn.novedad,
         gn.lat,
         gn.lng,
         gn.creado_en
       FROM guard_novedades gn
       WHERE gn.user_id = ?
         AND gn.fichaje_entrada_id = ?
       ORDER BY gn.creado_en ASC`,
      [userId, entradaId]
    );

  const novedadesWithPhotos: Array<{
    id: number;
    user_id: number;
    fichaje_entrada_id: number;
    servicio: string;
    turno: string;
    jornada: string;
    tipo_novedad: TipoNovedad;
    novedad: string;
    lat: number | null;
    lng: number | null;
    creado_en: Date | string;
    fotos: Array<{
      id: number;
      foto_url: string;
      creado_en: Date | string;
    }>;
  }> = [];

  for (const novedad of novedadRows) {
    const [fotoRows]: any =
      await pool.query(
        `SELECT
           id,
           foto_url,
           creado_en
         FROM guard_novedad_fotos
         WHERE novedad_id = ?
         ORDER BY id ASC`,
        [novedad.id]
      );

    novedadesWithPhotos.push({
      ...novedad,
      fotos: fotoRows || [],
    });
  }

  const {
    entradaNovedad,
    salidaNovedad,
    novedadesTurno,
  } = classifyTurnNovelties(
    novedadesWithPhotos,
    entrada.hora,
    salida.hora
  );

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  const fileName =
    `reporte-turno-${userId}-${entradaId}-${salidaId}-${stamp}.pdf`;

  const filePath = path.join(
    reportesTurnoDir,
    fileName
  );

  const pdfUrl =
    `/uploads/reportes_turno/${fileName}`;

  try {
    await new Promise<void>(
      (resolve, reject) => {
        const doc = new PDFDocument({
        size: "LETTER",
        margin: PDF_LAYOUT.left,
        info: {
          Title:
            `Reporte de turno - ${entrada.lugar_trabajo}`,
          Author:
            "JLBS Servicios S.A. DE C.V.",
          Subject:
            "Bitácora de turno",
        },
      });

      const stream =
        fs.createWriteStream(filePath);

      stream.on("finish", () =>
        resolve()
      );
      stream.on("error", reject);
      doc.on("error", reject);

      doc.pipe(stream);

      const addSpecialNoveltyEvidencePages = (
        title: string,
        novelty:
          | (typeof novedadesWithPhotos)[number]
          | null
      ) => {
        if (!novelty) {
          return;
        }

        const fotos = Array.isArray(novelty.fotos)
          ? novelty.fotos
          : [];

        const totalPages = Math.max(fotos.length, 1);

        for (
          let fotoIndex = 0;
          fotoIndex < totalPages;
          fotoIndex += 1
        ) {
          const foto = fotos[fotoIndex] || null;

          addReportPage(doc);

          addPdfPageTitle(
            doc,
            fotos.length > 1
              ? `${title} - FOTO ${fotoIndex + 1} DE ${fotos.length}`
              : title,
            `${formatPdfDate(
              novelty.creado_en
            )} - ${formatPdfTime(
              novelty.creado_en
            )}`
          );

          addPdfInfoGrid(doc, [
            {
              label: "Ubicación",
              value:
                novelty.lat != null &&
                novelty.lng != null
                  ? `${novelty.lat}, ${novelty.lng}`
                  : "-",
            },
          ]);

          addPdfParagraph(
            doc,
            "Descripción de la novedad",
            novelty.novedad ||
              "Sin descripción"
          );

          addLargePdfImage(
            doc,
            foto?.foto_url || null,
            "Esta novedad no contiene fotografía de evidencia."
          );
        }
      };

      /* ========================================= */
      /* PÁGINA 1: SOLO DATOS GENERALES           */
      /* ========================================= */
      addLetterheadBackground(doc);
      resetContentPosition(doc);

      addPdfPageTitle(
        doc,
        "REPORTE / BITÁCORA DE TURNO",
        `Generado: ${formatPdfDate(
          new Date()
        )} ${formatPdfTime(new Date())}`
      );

      addPdfSectionTitle(
        doc,
        "Datos generales"
      );

      addPdfInfoGrid(doc, [
        {
          label: "Guardia",
          value: user.nombre,
        },
        {
          label: "Correo",
          value: user.email,
        },
        {
          label: "Servicio",
          value:
            entrada.lugar_trabajo,
        },
        {
          label: "Jornada",
          value: entrada.jornada,
        },
        {
          label: "Fecha",
          value: formatPdfDate(
            entrada.hora
          ),
        },
        {
          label: "Novedades durante el turno",
          value:
            novedadesTurno.length,
        },
      ]);

      /* ========================================= */
      /* EVIDENCIA DEL FICHAJE DE ENTRADA          */
      /* ========================================= */
      addReportPage(doc);

      addPdfPageTitle(
        doc,
        "EVIDENCIA DE ENTRADA",
        `${formatPdfDate(
          entrada.hora
        )} - ${formatPdfTime(
          entrada.hora
        )}`
      );

      addPdfInfoGrid(doc, [
        {
          label: "Ubicación",
          value:
            entrada.lat != null &&
            entrada.lng != null
              ? `${entrada.lat}, ${entrada.lng}`
              : "-",
        },
        {
          label: "Novedad de entrada",
          value:
            entradaNovedad?.novedad ||
            entrada.novedades ||
            "Sin novedades",
        },
      ]);

      addLargePdfImage(
        doc,
        entrada.foto_url,
        "No se registró fotografía de entrada."
      );

      /* ========================================= */
      /* EVIDENCIA DE LA NOVEDAD DE ENTRADA        */
      /* ========================================= */
      addSpecialNoveltyEvidencePages(
        "EVIDENCIA DE NOVEDAD DE ENTRADA",
        entradaNovedad
      );

      /* ========================================= */
      /* NOVEDADES DURANTE EL TURNO                */
      /* ========================================= */
      novedadesTurno.forEach(
        (novedad, index) => {
          const fotos =
            Array.isArray(
              novedad.fotos
            )
              ? novedad.fotos
              : [];

          const totalPages = Math.max(
            fotos.length,
            1
          );

          for (
            let fotoIndex = 0;
            fotoIndex < totalPages;
            fotoIndex += 1
          ) {
            const foto =
              fotos[fotoIndex] || null;

            addReportPage(doc);

            const detailParts = [
              `Registro ${index + 1} de ${novedadesTurno.length}`,
              fotos.length > 1
                ? `Foto ${fotoIndex + 1} de ${fotos.length}`
                : "",
              `${formatPdfDate(
                novedad.creado_en
              )} - ${formatPdfTime(
                novedad.creado_en
              )}`,
            ].filter(Boolean);

            addPdfPageTitle(
              doc,
              "NOVEDADES DURANTE EL TURNO",
              detailParts.join(" - ")
            );

            addPdfInfoGrid(doc, [
              {
                label: "Ubicación",
                value:
                  novedad.lat != null &&
                  novedad.lng != null
                    ? `${novedad.lat}, ${novedad.lng}`
                    : "-",
              },
            ]);

            addPdfParagraph(
              doc,
              "Descripción",
              novedad.novedad ||
                "Sin descripción"
            );

            addLargePdfImage(
              doc,
              foto?.foto_url || null,
              "Esta novedad no contiene fotografía de evidencia."
            );
          }
        }
      );

      /* ========================================= */
      /* EVIDENCIA DE LA NOVEDAD DE SALIDA         */
      /* ========================================= */
      addSpecialNoveltyEvidencePages(
        "EVIDENCIA DE NOVEDAD DE SALIDA",
        salidaNovedad
      );

      /* ========================================= */
      /* EVIDENCIA DEL FICHAJE DE SALIDA           */
      /* ========================================= */
      addReportPage(doc);

      addPdfPageTitle(
        doc,
        "EVIDENCIA DE SALIDA",
        `${formatPdfDate(
          salida.hora
        )} - ${formatPdfTime(
          salida.hora
        )}`
      );

      addPdfInfoGrid(doc, [
        {
          label: "Ubicación",
          value:
            salida.lat != null &&
            salida.lng != null
              ? `${salida.lat}, ${salida.lng}`
              : "-",
        },
        {
          label: "Novedad de salida",
          value:
            salidaNovedad?.novedad ||
            salida.novedades ||
            "Sin novedades",
        },
      ]);

      addLargePdfImage(
        doc,
        salida.foto_url,
        "No se registró fotografía de salida."
      );

      /* ========================================= */
      /* FIRMA DE CIERRE DEL TURNO                 */
      /* ========================================= */
      if (reportFirmaUrl) {
        addReportPage(doc);

        addPdfPageTitle(
          doc,
          "FIRMA DE CIERRE DEL TURNO",
          `${formatPdfDate(salida.hora)} - ${formatPdfTime(salida.hora)}`
        );

        addPdfInfoGrid(doc, [
          {
            label: "Guardia",
            value: user.nombre,
          },
          {
            label: "Servicio",
            value: salida.lugar_trabajo,
          },
          {
            label: "Jornada",
            value: salida.jornada,
          },
          {
            label: "Hora de salida",
            value: formatPdfTime(salida.hora),
          },
        ]);

        addPdfSectionTitle(doc, "Firma del guardia");
        addSignaturePdfImage(doc, reportFirmaUrl);

        doc
          .moveDown(1.1)
          .font("Helvetica")
          .fontSize(8.5)
          .fillColor("#64748b")
          .text(
            "La firma corresponde al cierre de este turno y queda asociada a la bitácora generada.",
            PDF_LAYOUT.left,
            doc.y,
            {
              width: PDF_CONTENT_WIDTH,
              align: "center",
            }
          );
      }

        doc.end();
      }
    );
  } catch (pdfFileError) {
    /*
     * Si PDFKit o el stream fallan a mitad de escritura, eliminamos cualquier
     * archivo parcial para que el administrador nunca abra una bitácora dañada.
     */
    safeUnlink(filePath);
    throw pdfFileError;
  }

  let reporteId: number;

  try {
    if (existingReport) {
      const oldPdfPath =
        resolveUploadPath(
          existingReport.pdf_url
        );

      await pool.query(
        `UPDATE reportes_turno
         SET servicio = ?,
             turno = ?,
             jornada = ?,
             fecha = ?,
             hora_entrada = ?,
             hora_salida = ?,
             total_novedades = ?,
             pdf_url = ?,
             firma_url = ?,
             creado_en = NOW()
         WHERE id = ?`,
        [
          entrada.lugar_trabajo,
          entrada.turno,
          entrada.jornada,
          entrada.fecha,
          entrada.hora,
          salida.hora,
          novedadesTurno.length,
          pdfUrl,
          reportFirmaUrl,
          existingReport.id,
        ]
      );

      reporteId = Number(
        existingReport.id
      );

      if (
        oldPdfPath &&
        oldPdfPath !== filePath
      ) {
        safeUnlink(oldPdfPath);
      }
    } else {
      const [insertResult]: any =
        await pool.query(
          `INSERT INTO reportes_turno (
            user_id,
            fichaje_entrada_id,
            fichaje_salida_id,
            servicio,
            turno,
            jornada,
            fecha,
            hora_entrada,
            hora_salida,
            total_novedades,
            pdf_url,
            firma_url,
            creado_en
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            userId,
            entradaId,
            salidaId,
            entrada.lugar_trabajo,
            entrada.turno,
            entrada.jornada,
            entrada.fecha,
            entrada.hora,
            salida.hora,
            novedadesTurno.length,
            pdfUrl,
            reportFirmaUrl,
          ]
        );

      reporteId = Number(
        insertResult.insertId
      );
    }
  } catch (databaseError) {
    /*
     * El archivo ya fue generado, pero si no podemos asociarlo a
     * reportes_turno no debe quedar como archivo huérfano en uploads.
     */
    safeUnlink(filePath);
    throw databaseError;
  }

  return {
    reporteId,
    pdfUrl,
    firmaUrl: reportFirmaUrl,
  };

}

async function ensurePendingTurnReportRecord(params: {
  userId: number;
  entradaId: number;
  salidaId: number;
  firmaUrl?: string | null;
}) {
  const {
    userId,
    entradaId,
    salidaId,
    firmaUrl = null,
  } = params;

  const [existingRows]: any = await pool.query(
    `SELECT id, pdf_url, firma_url
     FROM reportes_turno
     WHERE user_id = ?
       AND fichaje_entrada_id = ?
       AND fichaje_salida_id = ?
     LIMIT 1`,
    [userId, entradaId, salidaId]
  );

  if (existingRows.length > 0) {
    const existing = existingRows[0];

    if (firmaUrl && !existing.firma_url) {
      await pool.query(
        `UPDATE reportes_turno
         SET firma_url = ?
         WHERE id = ?`,
        [firmaUrl, existing.id]
      );
    }

    return {
      id: Number(existing.id),
      pdf_url: String(existing.pdf_url || ""),
      firma_url: firmaUrl || existing.firma_url || null,
    };
  }

  const [entradaRows]: any = await pool.query(
    `SELECT
       lugar_trabajo,
       turno,
       jornada,
       fecha,
       hora
     FROM fichajes
     WHERE id = ?
       AND user_id = ?
       AND tipo = 'IN'
     LIMIT 1`,
    [entradaId, userId]
  );

  const [salidaRows]: any = await pool.query(
    `SELECT hora
     FROM fichajes
     WHERE id = ?
       AND user_id = ?
       AND tipo = 'OUT'
     LIMIT 1`,
    [salidaId, userId]
  );

  if (
    entradaRows.length === 0 ||
    salidaRows.length === 0
  ) {
    throw new Error(
      "No se encontraron los fichajes necesarios para dejar el reporte pendiente."
    );
  }

  const entrada = entradaRows[0];
  const salida = salidaRows[0];

  const [countRows]: any = await pool.query(
    `SELECT COUNT(*) AS total
     FROM guard_novedades
     WHERE user_id = ?
       AND fichaje_entrada_id = ?
       AND tipo_novedad = 'turno'`,
    [userId, entradaId]
  );

  const totalNovedades = Number(
    countRows?.[0]?.total || 0
  );

  /*
   * pdf_url se deja como cadena vacía de manera intencional. Así el cierre
   * aparece en el panel administrativo como "PDF pendiente" aunque PDFKit
   * haya fallado después de guardar correctamente la salida.
   */
  const [insertResult]: any = await pool.query(
    `INSERT INTO reportes_turno (
       user_id,
       fichaje_entrada_id,
       fichaje_salida_id,
       servicio,
       turno,
       jornada,
       fecha,
       hora_entrada,
       hora_salida,
       total_novedades,
       pdf_url,
       firma_url,
       creado_en
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      userId,
      entradaId,
      salidaId,
      entrada.lugar_trabajo,
      entrada.turno,
      entrada.jornada,
      entrada.fecha,
      entrada.hora,
      salida.hora,
      totalNovedades,
      "",
      firmaUrl,
    ]
  );

  return {
    id: Number(insertResult.insertId),
    pdf_url: "",
    firma_url: firmaUrl,
  };
}

router.get("/my-assigned-service", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const [rows]: any = await pool.query(
      `SELECT
         u.id,
         u.role,
         u.servicio_id,
         s.nombre AS servicio_nombre,
         s.activo AS servicio_activo
       FROM usuarios u
       LEFT JOIN servicios s ON s.id = u.servicio_id
       WHERE u.id = ?
       LIMIT 1`,
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }

    const user = rows[0];

    return res.json({
      success: true,
      service:
        user.servicio_id && user.servicio_nombre
          ? {
              id: Number(user.servicio_id),
              nombre: String(user.servicio_nombre),
              activo: Number(user.servicio_activo) === 1 ? 1 : 0,
            }
          : null,
    });
  } catch (err: any) {
    console.error("[MY ASSIGNED SERVICE ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al obtener el servicio asignado",
    });
  }
});

router.get("/my-assigned-shift", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const [rows]: any = await pool.query(
      `SELECT
         u.id,
         u.role,
         u.turno_id,
         ct.nombre AS turno_nombre,
         ct.activo AS turno_activo
       FROM usuarios u
       LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
       WHERE u.id = ?
       LIMIT 1`,
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }

    const user = rows[0];

    return res.json({
      success: true,
      shift:
        user.turno_id && user.turno_nombre
          ? {
              id: Number(user.turno_id),
              nombre: String(user.turno_nombre),
              activo: Number(user.turno_activo) === 1 ? 1 : 0,
            }
          : null,
    });
  } catch (err: any) {
    console.error("[MY ASSIGNED SHIFT ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al obtener el turno asignado",
    });
  }
});

router.post(
  "/punch",
  uploadFichaje.fields([
    { name: "foto", maxCount: 1 },
    { name: "firma", maxCount: 1 },
  ]),
  async (req: AuthRequest, res) => {
    const filesByField = ((req as any).files || {}) as Record<
      string,
      Express.Multer.File[]
    >;

    const uploadedFile = filesByField.foto?.[0] || null;
    const uploadedSignature = filesByField.firma?.[0] || null;

    const cleanupPunchUploads = () => {
      safeUnlink(uploadedFile?.path);
      safeUnlink(uploadedSignature?.path);
    };

    let punchLockUserId: number | null = null;

  try {
    console.log("=== NUEVO FICHAJE CON FOTO ===");
    console.log("BODY:", req.body);
    console.log("FILE:", uploadedFile ? uploadedFile.filename : "SIN ARCHIVO");
    console.log(
      "FIRMA:",
      uploadedSignature ? uploadedSignature.filename : "SIN FIRMA"
    );

    const userId = req.user?.id;
    if (!userId) {
      cleanupPunchUploads();
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const user = await getUserRole(Number(userId));

    if (!user) {
      cleanupPunchUploads();
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }

    if (String(user.role) !== "guard") {
      cleanupPunchUploads();
      return res.status(403).json({
        success: false,
        error: "Solo los guardias pueden registrar fichajes en este módulo.",
      });
    }

    const numericUserId = Number(userId);

    if (punchUsersInFlight.has(numericUserId)) {
      cleanupPunchUploads();
      return res.status(409).json({
        success: false,
        error:
          "Ya hay un fichaje de este guardia en proceso. Espera unos segundos antes de intentarlo nuevamente.",
      });
    }

    punchUsersInFlight.add(numericUserId);
    punchLockUserId = numericUserId;

    const {
      tipo,
      turno,
      lugar_trabajo,
      servicio,
      jornada,
      novedades,
      novedad_id,
      novedad_client_uuid,
      client_uuid,
      client_created_at,
      tracking_device_id,
      lat,
      lng,
    } = req.body || {};

    if (!uploadedFile) {
      cleanupPunchUploads();
      return res.status(400).json({
        success: false,
        error: "La foto es obligatoria para registrar entrada o salida.",
      });
    }

    if (!tipo) {
      cleanupPunchUploads();
      return res.status(400).json({
        success: false,
        error: "Falta el tipo de movimiento.",
      });
    }

    const tipoNorm = String(tipo).toUpperCase().trim();
    const trackingDeviceId =
      tipoNorm === "IN"
        ? normalizeTrackingDeviceId(
            tracking_device_id
          )
        : null;

    // La firma pertenece únicamente al cierre del turno.
    // Si una versión antigua/nueva de la app la enviara en un IN, se descarta.
    if (tipoNorm === "IN" && uploadedSignature) {
      safeUnlink(uploadedSignature.path);
    }

    const clientUuid = normalizeClientUuid(client_uuid);
    const noveltyClientUuid = normalizeClientUuid(novedad_client_uuid);
    const eventAt = resolveClientEventDate(client_created_at);

    if (clientUuid) {
      const [existingRows]: any = await pool.query(
        `SELECT
           id, user_id, tipo, turno, lugar_trabajo, jornada,
           fecha, hora, lat, lng, foto_url, novedades, client_uuid,
           tracking_device_id
         FROM fichajes
         WHERE user_id = ? AND client_uuid = ?
         LIMIT 1`,
        [userId, clientUuid]
      );

      if (existingRows.length > 0) {
        cleanupPunchUploads();
        const existing = existingRows[0];
        let reporteTurno = null;

        if (String(existing.tipo).toUpperCase() === "OUT") {
          const [reportRows]: any = await pool.query(
            `SELECT
               id,
               fichaje_entrada_id,
               fichaje_salida_id,
               pdf_url,
               firma_url
             FROM reportes_turno
             WHERE user_id = ? AND fichaje_salida_id = ?
             LIMIT 1`,
            [userId, existing.id]
          );

          if (reportRows.length > 0) {
            const reportRow = reportRows[0];

            /*
             * Si el OUT ya existía pero la primera generación del PDF falló,
             * un reintento idempotente puede terminar la bitácora sin crear
             * otro fichaje.
             */
            if (!String(reportRow.pdf_url || "").trim()) {
              try {
                const regenerated =
                  await generateTurnReportPDF({
                    userId: Number(userId),
                    entradaId: Number(
                      reportRow.fichaje_entrada_id
                    ),
                    salidaId: Number(
                      reportRow.fichaje_salida_id
                    ),
                    firmaUrl:
                      reportRow.firma_url || null,
                  });

                reporteTurno = {
                  id: regenerated.reporteId,
                  pdf_url: regenerated.pdfUrl,
                  download_url: regenerated.pdfUrl,
                  firma_url:
                    regenerated.firmaUrl,
                };
              } catch (retryPdfError: any) {
                console.error(
                  "[RETRY TURN REPORT ON DUPLICATE ERROR]",
                  retryPdfError?.message ||
                    retryPdfError
                );

                reporteTurno = {
                  id: reportRow.id,
                  pdf_url: "",
                  download_url: "",
                  firma_url:
                    reportRow.firma_url || null,
                  pending: true,
                };
              }
            } else {
              reporteTurno = {
                id: reportRow.id,
                pdf_url: reportRow.pdf_url,
                download_url: reportRow.pdf_url,
                firma_url:
                  reportRow.firma_url || null,
              };
            }
          }
        }

        return res.json({
          success: true,
          duplicate: true,
          item: existing,
          reporte_turno: reporteTurno,
        });
      }
    }

    let novedadIdNorm =
      novedad_id !== undefined &&
      novedad_id !== null &&
      novedad_id !== ""
        ? Number(novedad_id)
        : null;

    if (novedadIdNorm === null && noveltyClientUuid) {
      const [noveltyRows]: any = await pool.query(
        `SELECT id
         FROM guard_novedades
         WHERE user_id = ? AND client_uuid = ?
         LIMIT 1`,
        [userId, noveltyClientUuid]
      );

      if (noveltyRows.length > 0) {
        novedadIdNorm = Number(noveltyRows[0].id);
      }
    }

    if (novedadIdNorm !== null && !Number.isFinite(novedadIdNorm)) {
      cleanupPunchUploads();

      return res.status(400).json({
        success: false,
        error: "El identificador de la novedad no es válido.",
      });
    }

    if (!["IN", "OUT"].includes(tipoNorm)) {
      cleanupPunchUploads();
      return res.status(400).json({ success: false, error: "Tipo inválido (IN/OUT)" });
    }

    /*
     * DESCANSO PROGRAMADO
     * -------------------
     * El bloqueo se aplica únicamente a una NUEVA ENTRADA.
     *
     * - Nunca bloqueamos OUT: si administración asigna un descanso cuando el
     *   guardia ya está trabajando, debe poder finalizar su jornada.
     * - Consultamos la tabla en tiempo real. Si administración mueve o elimina
     *   el descanso de hoy, la siguiente entrada vuelve a quedar permitida.
     * - Para registros offline usamos la fecha real del evento aceptada por
     *   resolveClientEventDate(), no la hora en la que finalmente sincronizó.
     */
    if (tipoNorm === "IN") {
      const punchDateKey = formatMexicoDateKey(eventAt);

      const [restDayRows]: any = await pool.query(
        `SELECT id, fecha
         FROM descansos_guardias
         WHERE user_id = ?
           AND fecha = ?
         LIMIT 1`,
        [userId, punchDateKey],
      );

      if (restDayRows.length > 0) {
        cleanupPunchUploads();

        return res.status(409).json({
          success: false,
          code: "REST_DAY",
          rest_day: punchDateKey,
          error:
            "Hoy tienes un descanso programado. No puedes registrar entrada.",
        });
      }
    }

    const [lastRows]: any = await pool.query(
      `SELECT id, tipo, hora, turno, lugar_trabajo, jornada
       FROM fichajes
       WHERE user_id = ?
       ORDER BY hora DESC
       LIMIT 1`,
      [userId]
    );

    const lastPunch = lastRows.length > 0 ? lastRows[0] : null;
    const lastTipo = lastPunch ? String(lastPunch.tipo).toUpperCase() : null;

    if (tipoNorm === "IN" && lastTipo === "IN") {
      cleanupPunchUploads();
      return res.status(409).json({
        success: false,
        error: "Ya tienes una entrada registrada sin salida. Primero registra la salida.",
      });
    }

    if (tipoNorm === "OUT") {
      if (!lastTipo) {
        cleanupPunchUploads();
        return res.status(409).json({
          success: false,
          error: "No puedes registrar salida sin haber registrado una entrada antes.",
        });
      }

      if (lastTipo !== "IN") {
        cleanupPunchUploads();
        return res.status(409).json({
          success: false,
          error: "La última acción no es una entrada válida. No puedes registrar otra salida.",
        });
      }

      /* ===================================================== */
      /* FIRMA OBLIGATORIA PARA CERRAR EL TURNO               */
      /* ===================================================== */
      if (!uploadedSignature) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error:
            "La firma del guardia es obligatoria para registrar la salida y cerrar el turno.",
        });
      }

      /* ===================================================== */
      /* VALIDAR NOVEDAD OBLIGATORIA PARA FINALIZAR TURNO */
      /* ===================================================== */

      const exitNoveltyParams: any[] = [
        userId,
        lastPunch.id,
      ];

      let exitNoveltyIdSql = "";

      if (novedadIdNorm !== null) {
        exitNoveltyIdSql = "AND id = ?";
        exitNoveltyParams.push(
          novedadIdNorm
        );
      }

      const [novedadesRows]: any = await pool.query(
        `
        SELECT id
        FROM guard_novedades
        WHERE user_id = ?
          AND fichaje_entrada_id = ?
          AND tipo_novedad = 'salida'
          ${exitNoveltyIdSql}
        ORDER BY creado_en DESC
        LIMIT 1
        `,
        exitNoveltyParams
      );

      if (novedadesRows.length === 0) {
        cleanupPunchUploads();

        return res.status(409).json({
          success: false,
          error:
            "Debes registrar la novedad de salida antes de finalizar el turno.",
        });
      }

      const [assignmentRows]: any = await pool.query(
        `SELECT
           u.unidad_id,
           COALESCE(un.intervalo_inspeccion_minutos, 240) AS intervalo_inspeccion_minutos,
           COALESCE(un.primera_inspeccion_gracia_minutos, 30) AS primera_inspeccion_gracia_minutos
         FROM usuarios u
         LEFT JOIN unidades un ON un.id = u.unidad_id
         WHERE u.id = ?
         LIMIT 1`,
        [userId]
      );

      const assignment = assignmentRows?.[0] || null;
      const assignedUnitId = assignment?.unidad_id ? Number(assignment.unidad_id) : null;

      const [inspectionRows]: any = await pool.query(
        `SELECT
           iu.id,
           iu.unidad_id,
           iu.unidad,
           iu.hora,
           COALESCE(iun.intervalo_inspeccion_minutos, 240) AS unidad_intervalo_inspeccion_minutos,
           COALESCE(iun.primera_inspeccion_gracia_minutos, 30) AS unidad_primera_inspeccion_gracia_minutos
         FROM inspecciones_unidad iu
         LEFT JOIN unidades iun ON iun.id = iu.unidad_id
         WHERE iu.user_id = ?
           AND iu.fichaje_entrada_id = ?
           AND (? IS NULL OR iu.unidad_id = ?)
         ORDER BY iu.hora DESC
         LIMIT 1`,
        [userId, lastPunch.id, assignedUnitId, assignedUnitId]
      );

      const latestInspection = inspectionRows?.[0] || null;
      const inspectionRequired = Boolean(assignedUnitId || latestInspection);

      if (inspectionRequired) {
        const intervalMinutes = assignedUnitId
          ? Number(assignment?.intervalo_inspeccion_minutos || 240)
          : Number(latestInspection?.unidad_intervalo_inspeccion_minutos || 240);

        const graceMinutes = assignedUnitId
          ? Number(assignment?.primera_inspeccion_gracia_minutos || 30)
          : Number(latestInspection?.unidad_primera_inspeccion_gracia_minutos || 30);
        const dueAt = latestInspection?.hora
          ? new Date(latestInspection.hora)
          : new Date(lastPunch.hora);

        dueAt.setMinutes(
          dueAt.getMinutes() + (latestInspection ? intervalMinutes : graceMinutes)
        );

        if (!latestInspection || eventAt.getTime() >= dueAt.getTime()) {
          cleanupPunchUploads();
          return res.status(409).json({
            success: false,
            code: latestInspection ? "INSPECTION_OVERDUE" : "INSPECTION_REQUIRED",
            error: latestInspection
              ? "La inspección de la unidad está vencida. Registra una nueva inspección antes de finalizar."
              : "Debes registrar la inspección de la unidad antes de finalizar el turno.",
            due_at: dueAt.toISOString(),
          });
        }
      }
    }

    let servicioNorm = "";
    let turnoNorm = "";
    let jornadaNorm = "";

    if (tipoNorm === "IN") {
      servicioNorm = normalizeServicio(lugar_trabajo || servicio);
      turnoNorm = normalizeTurno(turno);
      jornadaNorm = normalizeJornada(jornada, turnoNorm);

      if (!servicioNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "Debes seleccionar un servicio.",
        });
      }

      if (!turnoNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "Debes seleccionar un turno.",
        });
      }

      if (!TURNOS_VALIDOS.includes(turnoNorm)) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado no es válido.",
        });
      }

      if (!jornadaNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "No se pudo determinar una jornada válida para el fichaje.",
        });
      }
      
    } else {
      servicioNorm =
        String(lastPunch?.lugar_trabajo || "").trim() ||
        normalizeServicio(lugar_trabajo || servicio);

      turnoNorm =
        String(lastPunch?.turno || "").trim() ||
        normalizeTurno(turno);

      jornadaNorm =
        String(lastPunch?.jornada || "").trim() ||
        normalizeJornada(jornada, turnoNorm);

      if (!servicioNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "No se pudo determinar el servicio de la entrada abierta.",
        });
      }

      if (!turnoNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "No se pudo determinar el turno de la entrada abierta.",
        });
      }

      if (!TURNOS_VALIDOS.includes(turnoNorm)) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "El turno de la entrada abierta no es válido.",
        });
      }

      if (!jornadaNorm) {
        cleanupPunchUploads();
        return res.status(400).json({
          success: false,
          error: "No se pudo determinar una jornada válida para la salida.",
        });
      }
    }

    const latNum = lat !== undefined && lat !== "" ? Number(lat) : null;
    const lngNum = lng !== undefined && lng !== "" ? Number(lng) : null;

    const latFinal = Number.isFinite(latNum as number) ? latNum : null;
    const lngFinal = Number.isFinite(lngNum as number) ? lngNum : null;

    const novedadesNorm = String(novedades || "").trim();

    const now = eventAt;
    const fecha = formatMexicoDateKey(now);
    const foto_url = `/uploads/fichajes/${uploadedFile.filename}`;
    const firma_url =
      tipoNorm === "OUT" && uploadedSignature
        ? `/uploads/firmas_turno/${uploadedSignature.filename}`
        : null;


    console.log("INSERTANDO EN BD:", {
      userId,
      tipoNorm,
      turnoNorm,
      servicioNorm,
      jornadaNorm,
      fecha,
      latFinal,
      lngFinal,
      novedadesNorm,
      foto_url,
      firma_url,
      trackingDeviceBound:
        Boolean(trackingDeviceId),
    });

    const connection = await pool.getConnection();
    let result: any;

    try {
      await connection.beginTransaction();

      const [insertResult]: any = await connection.query(
        `INSERT INTO fichajes (
          user_id,
          tipo,
          turno,
          lugar_trabajo,
          jornada,
          fecha,
          hora,
          lat,
          lng,
          foto_url,
          novedades,
          client_uuid,
          tracking_device_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          tipoNorm,
          turnoNorm,
          servicioNorm,
          jornadaNorm,
          fecha,
          now,
          latFinal,
          lngFinal,
          foto_url,
          novedadesNorm || null,
          clientUuid,
          trackingDeviceId,
        ]
      );

      result = insertResult;

      console.log("FICHAJE GUARDADO:", result.insertId);

      if (tipoNorm === "IN") {
        if (novedadIdNorm !== null) {
          await connection.query(
            `
            UPDATE guard_novedades
            SET fichaje_entrada_id = ?
            WHERE id = ?
              AND user_id = ?
              AND tipo_novedad = 'entrada'
              AND fichaje_entrada_id IS NULL
            `,
            [
              result.insertId,
              novedadIdNorm,
              userId,
            ]
          );
        } else {
          /*
           * Compatibilidad temporal con versiones anteriores
           * de la app que todavía no envían novedad_id.
           */
          await connection.query(
            `
            UPDATE guard_novedades
            SET fichaje_entrada_id = ?
            WHERE user_id = ?
              AND tipo_novedad = 'entrada'
              AND fichaje_entrada_id IS NULL
            ORDER BY creado_en DESC
            LIMIT 1
            `,
            [
              result.insertId,
              userId,
            ]
          );
        }

        console.log(
          "✅ Novedad de entrada asociada al fichaje",
          result.insertId
        );
      }

      if (
        tipoNorm === "OUT" &&
        novedadIdNorm !== null &&
        lastPunch?.id
      ) {
        await connection.query(
          `
          UPDATE guard_novedades
          SET fichaje_entrada_id = ?
          WHERE id = ?
            AND user_id = ?
            AND tipo_novedad = 'salida'
          `,
          [
            lastPunch.id,
            novedadIdNorm,
            userId,
          ]
        );
      }

      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    io.emit("guardia_en_turno_update");

/* ===================================================== */
/* GUARDAR NOTIFICACIÓN EN BD */
/* ===================================================== */
try {
  const [userInfo]: any = await pool.query(
    `SELECT nombre FROM usuarios WHERE id = ? LIMIT 1`,
    [userId]
  );

  const nombre = userInfo?.[0]?.nombre || "Guardia";

  let mensaje = "";

  if (tipoNorm === "IN") {
    mensaje = `${nombre} inició su turno y quedó en monitoreo GPS en ${servicioNorm}`;
  }

  if (tipoNorm === "OUT") {
    mensaje = `${nombre} finalizó su turno y su monitoreo GPS en ${servicioNorm}`;
  }

  await pool.query(
    `
    INSERT INTO notificaciones (
      tipo,
      mensaje,
      referencia_id,
      leida,
      vista
    )
    VALUES (?, ?, ?, 0, 0)
    `,
    [
      tipoNorm === "IN" ? "entrada" : "salida",
      mensaje,
      result.insertId
    ]
  );

  console.log("✅ Notificación guardada en BD");

} catch (notificationError) {
  console.error(
    "❌ Error guardando notificación:",
    notificationError
  );
}

/* ===================================================== */
/* 🔥 EVENTO EN TIEMPO REAL PARA ADMIN */
/* ===================================================== */
try {
  // obtener nombre del usuario (para mostrar en admin)
  const [userInfo]: any = await pool.query(
    `SELECT nombre FROM usuarios WHERE id = ? LIMIT 1`,
    [userId]
  );

  const nombre = userInfo?.[0]?.nombre || "Guardia";

  io.emit("guardia:estado", {
    user_id: userId,
    nombre,
    servicio: servicioNorm,
    turno: turnoNorm,
    jornada: jornadaNorm,
    tipo: tipoNorm, // IN o OUT
    monitoreo_gps:
      tipoNorm === "IN"
        ? "INICIADO"
        : "FINALIZADO",
    hora: now,
  });

  console.log("📡 Evento enviado por socket");
} catch (socketError) {
  console.error("❌ Error socket:", socketError);
}
/* ===================================================== */
/* 📧 NOTIFICACIONES POR CORREO SIN BLOQUEAR EL FICHAJE  */
/* ===================================================== */
/*
 * El fichaje ya quedó guardado en MySQL antes de llegar a este punto.
 * El correo es una tarea secundaria y NO debe mantener esperando al teléfono.
 *
 * Esto es especialmente importante para la cola offline:
 * si SMTP tarda o se queda esperando, la app podría seguir mostrando el
 * fichaje como pendiente aunque el registro ya exista en la base de datos.
 */
if (tipoNorm === "IN") {
  void (async () => {
    try {
      const [userInfo]: any = await pool.query(
        `SELECT nombre, email FROM usuarios WHERE id = ? LIMIT 1`,
        [userId]
      );

      if (userInfo.length > 0) {
        const usuario = userInfo[0];

        await sendGuardEntryNotification({
          nombre: usuario.nombre,
          correo: usuario.email,
          servicio: servicioNorm,
          turno: turnoNorm,
          jornada: jornadaNorm,
          fecha,
          hora: now.toLocaleTimeString("es-MX"),
        });
      }
    } catch (mailError) {
      console.error("❌ Error enviando correo de entrada:", mailError);
    }
  })();
}

if (tipoNorm === "OUT") {
  void (async () => {
    try {
      const [userInfo]: any = await pool.query(
        `SELECT nombre, email FROM usuarios WHERE id = ? LIMIT 1`,
        [userId]
      );

      if (userInfo.length > 0) {
        const usuario = userInfo[0];

        await sendGuardExitNotification({
          nombre: usuario.nombre,
          correo: usuario.email,
          servicio: servicioNorm,
          turno: turnoNorm,
          jornada: jornadaNorm,
          fecha,
          hora: now.toLocaleTimeString("es-MX"),
        });
      }
    } catch (mailError) {
      console.error("❌ Error enviando correo de salida:", mailError);
    }
  })();
}
    let reporteTurno: null | {
      id: number;
      pdf_url: string;
      download_url: string;
      firma_url?: string | null;
      pending?: boolean;
    } = null;

    if (tipoNorm === "OUT" && lastPunch?.id) {
      try {
        const generated = await generateTurnReportPDF({
          userId: Number(userId),
          entradaId: Number(lastPunch.id),
          salidaId: Number(result.insertId),
          firmaUrl: firma_url,
        });

        reporteTurno = {
          id: generated.reporteId,
          pdf_url: generated.pdfUrl,
          download_url: generated.pdfUrl,
          firma_url: generated.firmaUrl,
        };
      } catch (pdfErr: any) {
        console.error(
          "[GENERATE TURN REPORT ERROR]",
          pdfErr?.message || pdfErr
        );

        /*
         * La salida ya está guardada y NO debe revertirse por un fallo
         * secundario de PDF. Dejamos un registro pendiente visible en admin
         * para que pueda regenerarse después.
         */
        try {
          const pendingReport =
            await ensurePendingTurnReportRecord({
              userId: Number(userId),
              entradaId: Number(lastPunch.id),
              salidaId: Number(result.insertId),
              firmaUrl: firma_url,
            });

          reporteTurno = {
            id: pendingReport.id,
            pdf_url: pendingReport.pdf_url,
            download_url:
              pendingReport.pdf_url,
            firma_url:
              pendingReport.firma_url,
            pending: true,
          };
        } catch (pendingReportError: any) {
          console.error(
            "[ENSURE PENDING TURN REPORT ERROR]",
            pendingReportError?.message ||
              pendingReportError
          );
        }
      }
    }

    return res.json({
      success: true,
      item: {
        id: result.insertId,
        user_id: userId,
        tipo: tipoNorm,
        turno: turnoNorm,
        lugar_trabajo: servicioNorm,
        servicio: servicioNorm,
        jornada: jornadaNorm,
        fecha,
        hora: now,
        lat: latFinal,
        lng: lngFinal,
        foto_url,
        novedades: novedadesNorm || null,
        client_uuid: clientUuid,
      },
      reporte_turno: reporteTurno,
    });
  } catch (err: any) {
    cleanupPunchUploads();
    console.error("[TIMECLOCK PUNCH ERROR]", err?.message || err);
    console.error(err);

    return res.status(500).json({
      success: false,
      error: "Error al registrar fichaje",
      detail: err?.message || String(err),
    });
  } finally {
    if (punchLockUserId != null) {
      punchUsersInFlight.delete(punchLockUserId);
    }
  }
});

router.post(
  "/novedades",
  uploadNovedades.array("fotos", 6),
  async (req: AuthRequest, res) => {
    const uploadedFiles = getUploadedFiles(req as any);

    try {
      console.log("=== NUEVA NOVEDAD DE TURNO ===");
      console.log("BODY:", req.body);
      console.log(
        "FILES:",
        uploadedFiles.length ? uploadedFiles.map((file) => file.filename) : "SIN FOTOS"
      );

      const userId = req.user?.id;

      if (!userId) {
        safeUnlinkMany(uploadedFiles);
        return res.status(401).json({ success: false, error: "No autorizado" });
      }

      const user = await getUserRole(Number(userId));

      if (!user) {
        safeUnlinkMany(uploadedFiles);
        return res.status(404).json({ success: false, error: "Usuario no encontrado" });
      }

      if (String(user.role) !== "guard") {
          safeUnlinkMany(uploadedFiles);

          return res.status(403).json({
            success: false,
            error: "Solo los guardias pueden registrar novedades en este módulo.",
          });
        }

        const {
          novedad,
          lat,
          lng,
          tipo_novedad,
          client_uuid,
          client_created_at
        } = req.body || {};

        const clientUuid = normalizeClientUuid(client_uuid);
        const eventAt = resolveClientEventDate(client_created_at);

        if (clientUuid) {
          const [existingRows]: any = await pool.query(
            `SELECT
               id, user_id, fichaje_entrada_id, servicio, turno, jornada,
               tipo_novedad, novedad, lat, lng, creado_en, client_uuid
             FROM guard_novedades
             WHERE user_id = ? AND client_uuid = ?
             LIMIT 1`,
            [userId, clientUuid]
          );

          if (existingRows.length > 0) {
            safeUnlinkMany(uploadedFiles);
            return res.json({
              success: true,
              duplicate: true,
              item: existingRows[0],
            });
          }
        }

        const tipoNovedadNorm =
          normalizeTipoNovedad(
            tipo_novedad
          );

        if (!tipoNovedadNorm) {
          safeUnlinkMany(uploadedFiles);

          return res.status(400).json({
            success: false,
            error:
              "El tipo de novedad debe ser entrada, turno o salida.",
          });
        }

        const openEntry = await getOpenEntry(Number(userId));

        const esNovedadEntrada =
          tipoNovedadNorm === "entrada";

        if (!openEntry && !esNovedadEntrada) {
          safeUnlinkMany(uploadedFiles);

          return res.status(409).json({
            success: false,
            error: "Debes tener una entrada abierta para registrar novedades.",
          });
        }
      const novedadNorm = String(novedad || "").trim();

      if (!novedadNorm) {
        safeUnlinkMany(uploadedFiles);
        return res.status(400).json({
          success: false,
          error: "Debes escribir la novedad.",
        });
      }

      const latNum = lat !== undefined && lat !== "" ? Number(lat) : null;
      const lngNum = lng !== undefined && lng !== "" ? Number(lng) : null;

      const latFinal = Number.isFinite(latNum as number) ? latNum : null;
      const lngFinal = Number.isFinite(lngNum as number) ? lngNum : null;

      const now = eventAt;

      const fichajeEntradaId =
        esNovedadEntrada
          ? null
          : openEntry?.id || null;

      const connection = await pool.getConnection();
      
      try {
        await connection.beginTransaction();

        const [result]: any = await connection.query(
          `INSERT INTO guard_novedades (
            user_id,
            fichaje_entrada_id,
            servicio,
            turno,
            jornada,
            tipo_novedad,
            novedad,
            lat,
            lng,
            creado_en,
            client_uuid
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            fichajeEntradaId,

            openEntry?.lugar_trabajo ||
            String(req.body.servicio || ""),

            openEntry?.turno ||
            String(req.body.turno || ""),

            openEntry?.jornada ||
            String(req.body.turno || ""),

            tipoNovedadNorm,
            novedadNorm,
            latFinal,
            lngFinal,
            now,
            clientUuid,
          ]
        );

        const novedadId = result.insertId;

        /* ===================================================== */
        /* GUARDAR NOTIFICACIÓN DE NOVEDAD EN BD */
        /* ===================================================== */
        try {
          const [userInfo]: any = await pool.query(
            `SELECT nombre FROM usuarios WHERE id = ? LIMIT 1`,
            [userId]
          );

          const nombre = userInfo?.[0]?.nombre || "Guardia";

          await connection.query(
            `
            INSERT INTO notificaciones (
              tipo,
              mensaje,
              referencia_id,
              leida,
              vista
            )
            VALUES (?, ?, ?, 0, 0)
            `,
            [
              "novedad",
              tipoNovedadNorm === "entrada"
                ? `${nombre} registró una novedad de entrada`
                : tipoNovedadNorm === "salida"
                  ? `${nombre} registró una novedad de salida`
                  : `${nombre} registró una novedad`,
              novedadId
            ]
          );

          console.log("✅ Notificación de novedad guardada");

        } catch (error) {
          console.error(
            "❌ Error guardando notificación de novedad:",
            error
          );
        }

        for (const file of uploadedFiles) {
          const fotoUrl = `/uploads/novedades/${file.filename}`;

          await connection.query(
            `INSERT INTO guard_novedad_fotos (
              novedad_id,
              foto_url,
              creado_en
            )
            VALUES (?, ?, ?)`,
            [novedadId, fotoUrl, now]
          );
        }

        await connection.commit();

        /* ===================================================== */
        /* RESPONDER PRIMERO AL GUARDIA                         */
        /* ===================================================== */
        /*
         * La novedad ya quedó persistida en MySQL y las fotos ya
         * quedaron asociadas. No hacemos esperar al teléfono a que
         * termine el correo SMTP, porque una conexión de correo lenta
         * podía dejar la app detenida en 100% aun cuando el archivo ya
         * había terminado de subir.
         */
        const responsePayload = {
          success: true,
          message: "Novedad registrada correctamente",
          item: {
            id: novedadId,
            user_id: userId,
            fichaje_entrada_id: fichajeEntradaId,
            tipo_novedad: tipoNovedadNorm,
            servicio:
              openEntry?.lugar_trabajo ||
              String(req.body.servicio || ""),
            turno:
              openEntry?.turno ||
              String(req.body.turno || ""),
            jornada:
              openEntry?.jornada ||
              String(req.body.turno || ""),
            novedad: novedadNorm,
            lat: latFinal,
            lng: lngFinal,
            creado_en: now,
            client_uuid: clientUuid,
            fotos: uploadedFiles.map(
              (file) => `/uploads/novedades/${file.filename}`
            ),
          },
        };

        if (!res.headersSent) {
          res.json(responsePayload);
        }

        /* ===================================================== */
        /* NOTIFICACIONES NO BLOQUEANTES                         */
        /* ===================================================== */
        void (async () => {
          try {
            const [userInfo]: any = await pool.query(
              `SELECT nombre FROM usuarios WHERE id = ? LIMIT 1`,
              [userId]
            );

            const nombre = userInfo?.[0]?.nombre || "Guardia";
            const servicioNotificacion =
              openEntry?.lugar_trabajo ||
              String(req.body.servicio || "Sin servicio");

            io.emit("guardia:novedad", {
              nombre,
              servicio: servicioNotificacion,
              novedad: novedadNorm,
              tipo_novedad: tipoNovedadNorm,
              hora: now,
            });

            console.log("📡 Evento de novedad enviado");

            try {
              await sendGuardNoveltyNotification({
                nombre,
                servicio: servicioNotificacion,
                novedad: novedadNorm,
                hora: now.toLocaleTimeString("es-MX"),
              });

              console.log("📧 Correo de novedad enviado");
            } catch (mailError) {
              console.error(
                "❌ Error enviando correo de novedad:",
                mailError
              );
            }
          } catch (notificationError) {
            console.error(
              "❌ Error enviando notificación de novedad:",
              notificationError
            );
          }
        })();

        return;
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    } catch (err: any) {
      safeUnlinkMany(uploadedFiles);
      console.error("[GUARD NOVEDAD ERROR]", err?.message || err);
      console.error(err);

      return res.status(500).json({
        success: false,
        error: "Error al registrar novedad",
        detail: err?.message || String(err),
      });
    }
  }
);

router.get("/novedades", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const rawLimit = Number(req.query.limit || 30);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 30;

    const [rows]: any = await pool.query(
      `SELECT
         gn.id,
         gn.user_id,
         gn.fichaje_entrada_id,
         gn.servicio,
         gn.turno,
         gn.jornada,
         gn.tipo_novedad,
         gn.client_uuid,
         gn.novedad,
         gn.lat,
         gn.lng,
         gn.creado_en
       FROM guard_novedades gn
       WHERE gn.user_id = ?
       ORDER BY gn.creado_en DESC
       LIMIT ?`,
      [userId, limit]
    );

    const novedadIds = rows.map((row: any) => Number(row.id));

    let fotosPorNovedad = new Map<number, any[]>();

    if (novedadIds.length > 0) {
      const [fotoRows]: any = await pool.query(
        `SELECT
           id,
           novedad_id,
           foto_url,
           creado_en
         FROM guard_novedad_fotos
         WHERE novedad_id IN (?)
         ORDER BY id ASC`,
        [novedadIds]
      );

      fotosPorNovedad = fotoRows.reduce((acc: Map<number, any[]>, row: any) => {
        const key = Number(row.novedad_id);
        const current = acc.get(key) || [];

        current.push({
          id: row.id,
          foto_url: row.foto_url,
          creado_en: row.creado_en,
        });

        acc.set(key, current);
        return acc;
      }, new Map<number, any[]>());
    }

    const items = rows.map((row: any) => ({
      ...row,
      fotos: fotosPorNovedad.get(Number(row.id)) || [],
    }));

    io.emit("guardia_en_turno_update");

    return res.json({
      success: true,
      items,
    });
  } catch (err: any) {
    console.error("[GUARD NOVEDADES HISTORY ERROR]", err?.message || err);

    return res.status(500).json({
      success: false,
      error: "Error al obtener novedades",
    });
  }
});

router.get("/current-shift-summary", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const openEntry = await getOpenEntry(Number(userId));

    if (!openEntry) {
      return res.json({
        success: true,
        in_shift: false,
        open_entry: null,
        elapsed_seconds: 0,
        novelty_count: 0,
        novelties: [],
      });
    }

    const [rows]: any = await pool.query(
      `SELECT
         gn.id,
         gn.tipo_novedad,
         gn.novedad,
         gn.lat,
         gn.lng,
         gn.creado_en,
         COUNT(gnf.id) AS fotos_count
       FROM guard_novedades gn
       LEFT JOIN guard_novedad_fotos gnf ON gnf.novedad_id = gn.id
       WHERE gn.user_id = ?
         AND gn.fichaje_entrada_id = ?
         AND gn.tipo_novedad = 'turno'
       GROUP BY gn.id
       ORDER BY gn.creado_en DESC`,
      [userId, openEntry.id]
    );

    const entryTime = new Date(openEntry.hora).getTime();
    const elapsedSeconds = Number.isFinite(entryTime)
      ? Math.max(0, Math.floor((Date.now() - entryTime) / 1000))
      : 0;

    return res.json({
      success: true,
      in_shift: true,
      open_entry: openEntry,
      elapsed_seconds: elapsedSeconds,
      novelty_count: rows.length,
      novelties: rows,
    });
  } catch (err: any) {
    console.error("[CURRENT SHIFT SUMMARY ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "No se pudo obtener el resumen del turno actual.",
    });
  }
});

router.post(
  "/admin/reportes-turno/:id/regenerar",
  requireAuth,
  requireRole("admin"),
  async (req: AuthRequest, res) => {
    try {
      const reporteId = Number(req.params.id);

      if (
        !reporteId ||
        !Number.isFinite(reporteId)
      ) {
        return res.status(400).json({
          success: false,
          error: "ID de reporte inválido.",
        });
      }

      const [reportRows]: any =
        await pool.query(
          `SELECT
             id,
             user_id,
             fichaje_entrada_id,
             fichaje_salida_id,
             firma_url
           FROM reportes_turno
           WHERE id = ?
           LIMIT 1`,
          [reporteId]
        );

      if (reportRows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Reporte no encontrado.",
        });
      }

      const report = reportRows[0];

      const generated =
        await generateTurnReportPDF({
          userId: Number(report.user_id),
          entradaId: Number(
            report.fichaje_entrada_id
          ),
          salidaId: Number(
            report.fichaje_salida_id
          ),
          firmaUrl:
            report.firma_url || null,
        });

      return res.json({
        success: true,
        message:
          "PDF de bitácora regenerado correctamente.",
        report: {
          id: generated.reporteId,
          pdf_url: generated.pdfUrl,
          download_url: generated.pdfUrl,
          firma_url:
            generated.firmaUrl,
        },
      });
    } catch (err: any) {
      console.error(
        "[ADMIN REGENERATE TURN REPORT ERROR]",
        err?.message || err
      );

      return res.status(500).json({
        success: false,
        error:
          "No se pudo regenerar el PDF de la bitácora.",
        detail:
          err?.message || String(err),
      });
    }
  }
);

router.get("/reportes-turno", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const rawLimit = Number(req.query.limit || 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 20;

    const [rows]: any = await pool.query(
      `SELECT
         id,
         user_id,
         fichaje_entrada_id,
         fichaje_salida_id,
         servicio,
         turno,
         jornada,
         fecha,
         hora_entrada,
         hora_salida,
         total_novedades,
         pdf_url,
         creado_en
       FROM reportes_turno
       WHERE user_id = ?
       ORDER BY creado_en DESC
       LIMIT ?`,
      [userId, limit]
    );

    return res.json({
      success: true,
      items: rows,
    });
  } catch (err: any) {
    console.error("[TURN REPORTS ERROR]", err?.message || err);

    return res.status(500).json({
      success: false,
      error: "Error al obtener reportes de turno",
    });
  }
});

router.post("/reportes-turno/generar", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const { fichaje_entrada_id, fichaje_salida_id } = req.body || {};

    const entradaId = Number(fichaje_entrada_id);
    const salidaId = Number(fichaje_salida_id);

    if (!entradaId || !salidaId) {
      return res.status(400).json({
        success: false,
        error: "Faltan fichaje_entrada_id y fichaje_salida_id.",
      });
    }

    const generated = await generateTurnReportPDF({
      userId: Number(userId),
      entradaId,
      salidaId,
    });

    return res.json({
      success: true,
      report: {
        id: generated.reporteId,
        pdf_url: generated.pdfUrl,
        download_url: generated.pdfUrl,
      },
    });
  } catch (err: any) {
    console.error("[GENERATE TURN REPORT MANUAL ERROR]", err?.message || err);

    return res.status(500).json({
      success: false,
      error: "Error al generar reporte de turno",
      detail: err?.message || String(err),
    });
  }
});

router.get("/history", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const rawLimit = Number(req.query.limit || 3);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 30)) : 3;

    const [rows]: any = await pool.query(
      `SELECT
         id,
         tipo,
         turno,
         lugar_trabajo,
         lugar_trabajo AS servicio,
         jornada,
         fecha,
         hora,
         lat,
         lng,
         foto_url,
         novedades
       FROM fichajes
       WHERE user_id = ?
       ORDER BY hora DESC
       LIMIT ?`,
      [userId, limit]
    );

    return res.json({
      success: true,
      items: rows,
    });
  } catch (err: any) {
    console.error("[TIMECLOCK HISTORY ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al obtener historial",
    });
  }
});

export default router;
