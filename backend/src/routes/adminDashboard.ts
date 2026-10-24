import { Router } from "express";
import { pool } from "../db";
import {
  requireAuth,
  requireRole,
  AuthRequest
} from "../middleware/authMiddleware";

const router = Router();

router.use(
  requireAuth,
  requireRole("admin")
);
router.get(
  "/ultimo-registro",
  async (_req: AuthRequest, res) => {

    try {

      const [rows]: any = await pool.query(`
        SELECT

          u.id,
          u.numero_empleado,
          u.nombre AS guardia,
          COALESCE(s.nombre,'Sin servicio') AS servicio,

          MAX(f.hora) AS ultimo_registro

        FROM usuarios u

        LEFT JOIN servicios s
          ON s.id = u.servicio_id

        LEFT JOIN fichajes f
          ON f.user_id = u.id
          AND f.tipo='IN'

        WHERE u.role='guard'

        GROUP BY

          u.id,
          u.numero_empleado,
          u.nombre,
          s.nombre

        ORDER BY ultimo_registro ASC
      `);

      const ahora = new Date();

        const items = rows.map((row: any) => {

        let dias: number | null = null;

            let estado = "SIN_REGISTROS";

            let color = "#6c757d";

            if (row.ultimo_registro) {

              const ultimo = new Date(row.ultimo_registro);

              dias = Math.floor(
                (ahora.getTime() - ultimo.getTime()) /
                (1000 * 60 * 60 * 24)
              );

              if (dias <= 2) {

                estado = "RECIENTE";
                color = "#198754";

              } else if (dias <= 4) {

                estado = "ATENCION";
                color = "#fd7e14";

              } else {

                estado = "CRITICO";
                color = "#dc3545";

              }

            }

            return {

              ...row,

              dias,

              estado,

              color

            };

        });

      return res.json({
        success:true,
        items
        });

    }

    catch(error){

      console.error(error);

      return res.status(500).json({

        success:false,

        error:"Error"

      });

    }

  }
);
export default router;