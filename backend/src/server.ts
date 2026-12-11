import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import path from "path";
import http from "http";
import { Server } from "socket.io";

import { pool } from "./db";

import authRoutes from "./routes/auth";
import timeclockRoutes from "./routes/timeclock";
import adminRoutes from "./routes/admin";
import servicesRoutes from "./routes/services";
import supervisionRoutes from "./routes/supervision";
import supervisionScheduleRoutes from "./routes/supervisionSchedule.routes";
import unitInspectionRoutes from "./routes/unitInspection";
import createGuardTrackingRoutes from "./routes/guardTracking";
import createPhotoVerificationRoutes from "./routes/photoVerification";

import guardOperationsRoutes, {
  sendPendingScheduledAnnouncementPushes,
  sendTodayRestDayPushes,
} from "./routes/guardOperations";

import createEmergencyRoutes from "./routes/emergencies";
import guardDocumentsRoutes from "./routes/guardDocuments";
import operativoRoutes, {
  ensureOperativoSchema,
} from "./routes/operativo";

import {
  requireAuth,
  requireRole,
} from "./middleware/authMiddleware";

import activeGuardsRoutes from "./routes/activeGuards";
import adminDashboardRoutes from "./routes/adminDashboard";

dotenv.config();

const app = express();

/* ===================================================== */
/* SOCKET.IO */
/* ===================================================== */

const server = http.createServer(app);

export const io = new Server(server, {
  cors: {
    origin: "*",
  },
});

io.on("connection", (socket) => {
  console.log(
    "🟢 Cliente conectado:",
    socket.id,
  );

  socket.on("disconnect", () => {
    console.log(
      "🔴 Cliente desconectado:",
      socket.id,
    );
  });
});

const guardTrackingRoutes =
  createGuardTrackingRoutes(io);

const photoVerificationRoutes =
  createPhotoVerificationRoutes(io);

/* ===================================================== */
/* COMUNICADOS PROGRAMADOS */
/* ===================================================== */

let scheduledPushRunning = false;

const runScheduledAnnouncementPushes =
  async () => {
    if (scheduledPushRunning) return;

    scheduledPushRunning = true;

    try {
      const results =
        await sendPendingScheduledAnnouncementPushes();

      const sent = results.reduce(
        (total, item) =>
          total +
          Number(item.push.sent || 0),
        0,
      );

      if (sent > 0) {
        console.log(
          `📲 ${sent} notificación(es) push programada(s) enviada(s).`,
        );
      }
    } catch (error) {
      console.error(
        "[SCHEDULED PUSH WORKER ERROR]",
        error,
      );
    } finally {
      scheduledPushRunning = false;
    }
  };

setTimeout(
  () =>
    void runScheduledAnnouncementPushes(),
  15000,
);

setInterval(
  () =>
    void runScheduledAnnouncementPushes(),
  60000,
);

/* ===================================================== */
/* RECORDATORIO DE DESCANSOS DEL DÍA */
/* ===================================================== */

let restDayPushRunning = false;

const runTodayRestDayPushes =
  async () => {
    if (restDayPushRunning) return;

    restDayPushRunning = true;

    try {
      const results =
        await sendTodayRestDayPushes();

      const sent = results.reduce(
        (total, item) =>
          total +
          Number(item.push.sent || 0),
        0,
      );

      if (sent > 0) {
        console.log(
          `🛌 ${sent} recordatorio(s) de descanso enviado(s).`,
        );
      }
    } catch (error) {
      console.error(
        "[REST DAY PUSH WORKER ERROR]",
        error,
      );
    } finally {
      restDayPushRunning = false;
    }
  };

setTimeout(
  () =>
    void runTodayRestDayPushes(),
  20000,
);

setInterval(
  () =>
    void runTodayRestDayPushes(),
  60000,
);

/* ===================================================== */
/* RECORDATORIOS DE VERIFICACIÓN FOTOGRÁFICA */
/* ===================================================== */

let photoVerificationWorkerRunning = false;

const runPhotoVerificationReminders = async () => {
  if (photoVerificationWorkerRunning) return;

  photoVerificationWorkerRunning = true;

  try {
    await photoVerificationRoutes.runReminderPass();
  } catch (error) {
    console.error(
      "[PHOTO VERIFICATION WORKER ERROR]",
      error,
    );
  } finally {
    photoVerificationWorkerRunning = false;
  }
};

setTimeout(
  () => void runPhotoVerificationReminders(),
  12000,
);

setInterval(
  () => void runPhotoVerificationReminders(),
  15000,
);

/* ===================================================== */
/* MIDDLEWARES GENERALES */
/* ===================================================== */

const allowedOrigins = [
  "https://admin.jlbservicios.com",
  "https://localhost",
];

app.use(
  cors({
    origin: (origin, callback) => {
      // Permite peticiones que no usan CORS, como curl,
      // servicios internos y algunas peticiones nativas.
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(null, false);
    },

    methods: [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ],

    allowedHeaders: [
      "Content-Type",
      "Authorization",
    ],
  }),
);

app.use(express.json());

app.use(
  express.urlencoded({
    extended: true,
  }),
);

app.use(
  "/uploads",
  express.static(
    path.join(
      process.cwd(),
      "uploads",
    ),
  ),
);

/* ===================================================== */
/* COMPROBACIÓN DEL SERVIDOR */
/* ===================================================== */

app.get("/api/ping", (_req, res) => {
  res.json({
    success: true,
  });
});

/* ===================================================== */
/* RUTAS */
/* ===================================================== */

app.use(
  "/api/admin",
  activeGuardsRoutes,
);

app.use(
  "/api/auth",
  authRoutes,
);

app.use(
  "/api/timeclock",
  requireAuth,
  timeclockRoutes,
);

app.use(
  "/api/unit-inspection",
  requireAuth,
  unitInspectionRoutes,
);

app.use(
  "/api/guard-operations",
  guardOperationsRoutes,
);

/*
 * Expediente digital del guardia ("Mis documentos").
 * Los archivos se guardan en private_uploads/ y solo se sirven
 * autenticados; NO quedan expuestos en /uploads.
 */
app.use(
  "/api/guard-documents",
  guardDocumentsRoutes,
);

/*
 * Personal operativo (Recursos Humanos): entrada/salida con evidencia.
 * Descansos y documentos reutilizan /api/guard-operations/rest-days
 * y /api/guard-documents.
 */
app.use(
  "/api/operativo",
  operativoRoutes,
);

ensureOperativoSchema().catch((error) => {
  console.error("[OPERATIVO SCHEMA ERROR]", error);
});

app.use(
  "/api/photo-verification",
  photoVerificationRoutes.router,
);

/*
 * El archivo emergencies.ts administra internamente
 * los permisos de guardia y administrador.
 */
app.use(
  "/api/emergencies",
  createEmergencyRoutes(io),
);

/* ===================================================== */
/* RASTREO GPS OPERATIVO */
/* ===================================================== */

app.use(
  "/api/guard-tracking",
  requireAuth,
  requireRole("guard", "supervisor"),
  guardTrackingRoutes.guardRouter,
);

app.use(
  "/api/admin/guard-tracking",
  requireAuth,
  requireRole("admin"),
  guardTrackingRoutes.adminRouter,
);

/*
 * IMPORTANTE:
 * servicesRoutes debe montarse ANTES de adminRoutes.
 *
 * Motivo: admin.ts también contiene rutas antiguas como GET /services.
 * Si adminRoutes se registra primero, Express responde /api/admin/services
 * desde admin.ts y esa respuesta no incluye gps_lat, gps_lng ni gps_radio_m.
 *
 * Al registrar servicesRoutes primero, las rutas actuales de servicios
 * (incluyendo ubicación GPS y creación con Google Maps) tienen prioridad.
 */
app.use(
  "/api",
  servicesRoutes,
);

app.use(
  "/api/admin",
  adminRoutes,
);

app.use(
  "/api/admin/dashboard",
  adminDashboardRoutes,
);

app.use(
  "/api",
  supervisionRoutes,
);

app.use(
  "/api",
  supervisionScheduleRoutes,
);

/* ===================================================== */
/* ESTADO DE LA BASE DE DATOS */
/* ===================================================== */

app.get("/api/health", async (_req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT 1 AS ok",
    );

    res.json({
      success: true,
      rows,
      db_type: "MySQL",
    });
  } catch (error) {
    console.error(
      "[HEALTH ERROR]",
      error,
    );

    res.status(500).json({
      success: false,
      error:
        "No conecta a MySQL",
    });
  }
});

/* ===================================================== */
/* INICIAR SERVIDOR */
/* ===================================================== */

const port = Number(
  process.env.PORT || 3000,
);

server.listen(
  port,
  "127.0.0.1",
  () => {
    console.log(
      `🚀 API + SOCKET corriendo en http://127.0.0.1:${port}`,
    );
  },
);
