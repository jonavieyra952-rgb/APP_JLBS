import { Router } from "express";
import { pool } from "../db";

const router = Router();

// Obtener guardias actualmente en turno
router.get("/guardias-en-turno", async (_req, res) => {
  try {
    const [rows]: any = await pool.query(`
      SELECT 
        f.id,
        f.user_id,
        u.nombre AS guardia_nombre,
        u.email AS guardia_email,
        f.lugar_trabajo AS servicio,
        f.turno,
        f.jornada,
        f.fecha,
        f.hora,
        f.tipo
      FROM fichajes f
      INNER JOIN usuarios u ON u.id = f.user_id
      INNER JOIN (
        SELECT user_id, MAX(id) as ultimo_id
        FROM fichajes
        GROUP BY user_id
      ) ultimo 
        ON ultimo.user_id = f.user_id 
        AND ultimo.ultimo_id = f.id
      WHERE f.tipo = 'IN'
      ORDER BY f.id DESC
    `);

    return res.json({
      success: true,
      items: rows
    });

  } catch (error) {
    console.error("[GUARDIAS EN TURNO ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo guardias en turno"
    });
  }
});

export default router;