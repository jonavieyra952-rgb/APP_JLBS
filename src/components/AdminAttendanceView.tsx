import { useMemo, useState } from "react";
import "./AdminAttendanceView.css";

type AttendanceRow = {
  id: number;
  numero_empleado: string;
  guardia: string;
  jornada: string;
  servicio: string;
  lunes: string;
  martes: string;
  miercoles: string;
  jueves: string;
  viernes: string;
  sabado: string;
  domingo: string;
};

type HistorialItem = {
  fecha: string;
  estado: string;
};

type UltimoRegistro = {
  id: number;
  numero_empleado: string;
  guardia: string;
  servicio: string;
  ultimo_registro: string | null;
  dias: number | null;
  estado: string;
  color: string;
};

type Props = {
  apiUrl: string;
  token: string;
  items: AttendanceRow[];
  loading: boolean;
  ultimosRegistros: UltimoRegistro[];
  loadingUltimosRegistros: boolean;
  startDate: string;
  endDate: string;
  setStartDate: (value: string) => void;
  setEndDate: (value: string) => void;
  onBuscar: () => void;
};

const DIA_KEYS = [
  "lunes",
  "martes",
  "miercoles",
  "jueves",
  "viernes",
  "sabado",
  "domingo",
] as const;

const DIA_LABELS = ["L", "M", "Mi", "J", "V", "S", "D"];

// A small, fixed palette so the same guard always gets the same avatar color.
const AVATAR_COLORS = [
  "#4f46e5",
  "#0ea5e9",
  "#16a34a",
  "#d97706",
  "#db2777",
  "#7c3aed",
  "#0d9488",
];

function colorForName(name: string) {
  const hash = name
    .split("")
    .reduce((acc, char) => acc + char.charCodeAt(0), 0);
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function diasDe(item: AttendanceRow) {
  return DIA_KEYS.map((key) => item[key]);
}

function contarEstado(item: AttendanceRow, estado: string) {
  return diasDe(item).filter((d) => d === estado).length;
}

function calcularPorcentaje(item: AttendanceRow) {
  const asistencias = contarEstado(item, "A");
  const descansos = contarEstado(item, "D");
  const diasLaborables = 7 - descansos;

  if (diasLaborables <= 0) return 100;
  return Math.round((asistencias / diasLaborables) * 100);
}

function obtenerEstadoGuardia(item: AttendanceRow) {
  const faltas = contarEstado(item, "F");
  if (faltas >= 5) return "CRITICO";
  if (faltas >= 3) return "ATENCION";
  return "NORMAL";
}

function pctColor(pct: number) {
  if (pct >= 80) return "var(--color-success)";
  if (pct >= 50) return "var(--color-warning)";
  return "var(--color-danger)";
}

export default function AdminAttendanceView({
  apiUrl,
  token,
  items,
  loading,
  ultimosRegistros,
  loadingUltimosRegistros,
  startDate,
  endDate,
  setStartDate,
  setEndDate,
  onBuscar,
}: Props) {
  const [filtroGuardia, setFiltroGuardia] = useState("");
  const [filtroServicio, setFiltroServicio] = useState("");
  const [guardiaSeleccionado, setGuardiaSeleccionado] =
    useState<AttendanceRow | null>(null);
  const [historialAsistencias, setHistorialAsistencias] = useState<
    HistorialItem[]
  >([]);
  const [historialCargando, setHistorialCargando] = useState(false);
  const [mostrarTodosRegistros, setMostrarTodosRegistros] =
  useState(false);

  const [mostrarTodosRanking, setMostrarTodosRanking] =
    useState(false);

  const [mostrarTodosCriticos, setMostrarTodosCriticos] =
    useState(false);

  const [mostrarTodosServicios, setMostrarTodosServicios] =
    useState(false);

  const guardias = useMemo(
    () => [...new Set(items.map((i) => i.guardia))],
    [items]
  );

  const servicios = useMemo(
    () => [...new Set(items.map((i) => i.servicio))],
    [items]
  );

  const filteredItems = useMemo(
    () =>
      items.filter((item) => {
        const coincideGuardia = !filtroGuardia || item.guardia === filtroGuardia;
        const coincideServicio =
          !filtroServicio || item.servicio === filtroServicio;
        return coincideGuardia && coincideServicio;
      }),
    [items, filtroGuardia, filtroServicio]
  );

  const totales = useMemo(() => {
    return filteredItems.reduce(
      (acc, item) => {
        acc.asistencias += contarEstado(item, "A");
        acc.descansos += contarEstado(item, "D");
        acc.faltas += contarEstado(item, "F");
        return acc;
      },
      { asistencias: 0, descansos: 0, faltas: 0 }
    );
  }, [filteredItems]);

  const rankingGuardias = useMemo(
    () =>
      [...filteredItems]
        .sort((a, b) => calcularPorcentaje(b) - calcularPorcentaje(a))
        .slice(0, 100),
    [filteredItems]
  );

  const guardiasCriticos = useMemo(
    () =>
      filteredItems.filter((item) => obtenerEstadoGuardia(item) === "CRITICO"),
    [filteredItems]
  );
const cumplimientoServicios = useMemo(() => {

  const servicios: Record<
    string,
    {
      asistencias: number;
      laborables: number;
    }
  > = {};

  filteredItems.forEach((item) => {

    const nombreServicio =
      item.servicio || "Sin servicio";

    if (!servicios[nombreServicio]) {
      servicios[nombreServicio] = {
        asistencias: 0,
        laborables: 0,
      };
    }

    const asistencias =
      contarEstado(item, "A");

    const descansos =
      contarEstado(item, "D");

    const laborables =
      7 - descansos;

    servicios[nombreServicio].asistencias += asistencias;
    servicios[nombreServicio].laborables += laborables;

  });

  return Object.entries(servicios)
    .map(([servicio, datos]) => ({

      servicio,

      porcentaje:
        datos.laborables === 0
          ? 100
          : Math.round(
              (datos.asistencias /
                datos.laborables) *
                100
            ),

    }))
    .sort(
      (a, b) =>
        b.porcentaje -
        a.porcentaje
    );

}, [filteredItems]);

const resumenUltimosRegistros = useMemo(() => {

  return {

    recientes: ultimosRegistros.filter(
      g => g.estado === "RECIENTE"
    ).length,

    atencion: ultimosRegistros.filter(
      g => g.estado === "ATENCION"
    ).length,

    criticos: ultimosRegistros.filter(
      g => g.estado === "CRITICO"
    ).length,

    sinRegistros: ultimosRegistros.filter(
      g => g.estado === "SIN_REGISTROS"
    ).length,

  };

}, [ultimosRegistros]);

const ultimosRegistrosOrdenados = useMemo(
  () =>
    [...ultimosRegistros].sort((a, b) => {
      if (a.dias === null) return -1;
      if (b.dias === null) return 1;
      return b.dias - a.dias;
    }),
  [ultimosRegistros]
);

const registrosVisibles = mostrarTodosRegistros
  ? ultimosRegistrosOrdenados
  : ultimosRegistrosOrdenados.slice(0, 3);

const rankingVisible = mostrarTodosRanking
  ? rankingGuardias
  : rankingGuardias.slice(0, 3);

const criticosVisibles = mostrarTodosCriticos
  ? guardiasCriticos
  : guardiasCriticos.slice(0, 3);

const serviciosVisibles = mostrarTodosServicios
  ? cumplimientoServicios
  : cumplimientoServicios.slice(0, 3);

  const cargarHistorialGuardia = async (guardia: AttendanceRow) => {
    setHistorialCargando(true);
    try {
      const response = await fetch(
        `${apiUrl}/api/admin/asistencias-historial/${guardia.id}`,
        {
          headers: {
            
            Authorization: `Bearer ${token}`,
          },
        }
      );
      const data = await response.json();
      setHistorialAsistencias(data.success ? data.items || [] : []);
    } catch (error) {
      console.error(error);
      setHistorialAsistencias([]);
    } finally {
      setHistorialCargando(false);
    }
  };

  const abrirDetalle = (item: AttendanceRow) => {
    setGuardiaSeleccionado(item);
    cargarHistorialGuardia(item);
  };

  const cerrarDetalle = () => {
    setGuardiaSeleccionado(null);
    setHistorialAsistencias([]);
  };

  const limpiarFiltros = () => {
    setFiltroGuardia("");
    setFiltroServicio("");
  };

  const exportarExcel = () => {
    const headers = [
      "No. Empleado",
      "Guardia",
      "Jornada",
      "Servicio",
      "Lunes",
      "Martes",
      "Miercoles",
      "Jueves",
      "Viernes",
      "Sabado",
      "Domingo",
    ];

    const rows = filteredItems.map((item) => [
      item.numero_empleado,
      item.guardia,
      item.jornada,
      item.servicio,
      item.lunes,
      item.martes,
      item.miercoles,
      item.jueves,
      item.viernes,
      item.sabado,
      item.domingo,
    ]);

    const escapeCsv = (value: string) => `"${String(value).replace(/"/g, '""')}"`;
    const csv = [headers, ...rows]
      .map((row) => row.map(escapeCsv).join(","))
      .join("\n");
    const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "Asistencias.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  const renderEstadoGuardia = (item: AttendanceRow) => {
    const estado = obtenerEstadoGuardia(item);
    if (estado === "CRITICO")
      return <span className="pill pill-danger">● Crítico</span>;
    if (estado === "ATENCION")
      return <span className="pill pill-warning">● Atención</span>;
    return <span className="pill pill-success">● Normal</span>;
  };

  const rankMedal = (index: number) => {
    if (index === 0) return "gold";
    if (index === 1) return "silver";
    if (index === 2) return "bronze";
    return "";
  };

  return (
    <div className="attendance-scope">
      <div className="row g-4">
        <div className="col-12">
          <section className="card admin-card border-0">
            <div className="card-body p-4">
              {/* ---------- Header ---------- */}
              <div className="mb-4">
                <span className="section-kicker">Control de asistencia</span>
                <h2 className="h3 mb-1">Registro de asistencia</h2>
                <p className="subtitle mb-0">
                  Consulta semanal de asistencia de guardias.
                </p>

                {startDate && endDate && (
                  <div className="period-banner mt-3">
                    <strong>Periodo consultado:</strong>
                    <span>
                      {startDate} al {endDate}
                    </span>
                  </div>
                )}
              </div>

              {/* ---------- Toolbar ---------- */}
              <div className="toolbar mb-4">
                <div className="row g-3">
                  <div className="col-md-3">
                    <label className="form-label">Fecha inicio</label>
                    <input
                      type="date"
                      className="form-control"
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                    />
                  </div>

                  <div className="col-md-3">
                    <label className="form-label">Fecha fin</label>
                    <input
                      type="date"
                      className="form-control"
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                    />
                  </div>

                  <div className="col-md-2 d-flex align-items-end">
                    <button className="btn btn-primary w-100" onClick={onBuscar}>
                      Buscar
                    </button>
                  </div>

                  <div className="col-md-2 d-flex align-items-end">
                    <button
                      className="btn btn-success w-100"
                      onClick={exportarExcel}
                    >
                      Excel
                    </button>
                  </div>

                  <div className="col-md-2 d-flex align-items-end">
                    <button
                      className="btn btn-outline-secondary w-100"
                      onClick={limpiarFiltros}
                    >
                      Limpiar
                    </button>
                  </div>
                </div>

                <div className="row g-3 mt-1">
                  <div className="col-md-4">
                    <label className="form-label">Guardia</label>
                    <select
                      className="form-select"
                      value={filtroGuardia}
                      onChange={(e) => setFiltroGuardia(e.target.value)}
                    >
                      <option value="">Todos</option>
                      {guardias.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="col-md-4">
                    <label className="form-label">Servicio</label>
                    <select
                      className="form-select"
                      value={filtroServicio}
                      onChange={(e) => setFiltroServicio(e.target.value)}
                    >
                      <option value="">Todos</option>
                      {servicios.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* ---------- Stat cards ---------- */}
              <div className="row g-3 mt-1">
                <div className="col-6 col-md-3">
                  <div className="stat-card">
                    <div className="stat-label">Guardias</div>
                    <div className="stat-value">{filteredItems.length}</div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="stat-card">
                    <div className="stat-label">Asistencias</div>
                    <div className="stat-value" style={{ color: "var(--color-success)" }}>
                      {totales.asistencias}
                    </div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="stat-card">
                    <div className="stat-label">Descansos</div>
                    <div className="stat-value" style={{ color: "var(--color-warning)" }}>
                      {totales.descansos}
                    </div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="stat-card">
                    <div className="stat-label">Faltas</div>
                    <div className="stat-value" style={{ color: "var(--color-danger)" }}>
                      {totales.faltas}
                    </div>
                  </div>
                </div>
              </div>

              {/* ---------- Table ---------- */}
              <div className="table-shell">
                <div className="table-responsive">
                  <table className="table mb-0">
                    <thead>
                      <tr>
                        <th>No. Empleado</th>
                        <th>Guardia</th>
                        <th>Turno</th>
                        <th>Servicio</th>
                        <th>Estado</th>
                        {DIA_LABELS.map((label) => (
                          <th key={label} className="text-center">
                            {label}
                          </th>
                        ))}
                        <th>%</th>
                      </tr>
                    </thead>

                    <tbody>
                      {filteredItems.map((item) => {
                        const pct = calcularPorcentaje(item);
                        return (
                          <tr key={item.id} onClick={() => abrirDetalle(item)}>
                            <td>{item.numero_empleado}</td>
                            <td>
                              <span className="guard-name">
                                <span
                                  className="avatar-sm"
                                  style={{
                                    background: colorForName(item.guardia),
                                  }}
                                >
                                  {item.guardia.charAt(0).toUpperCase()}
                                </span>
                                {item.guardia}
                              </span>
                            </td>
                            <td>
                              <span className="turno-chip">{item.jornada}</span>
                            </td>
                            <td>{item.servicio}</td>
                            <td>{renderEstadoGuardia(item)}</td>
                            {diasDe(item).map((dia, i) => (
                              <td key={i} className="text-center">
                                <span className={`day-chip ${dia}`}>{dia}</span>
                              </td>
                            ))}
                            <td>
                              <div className="pct-cell">
                                <div className="pct-track">
                                  <div
                                    className="pct-fill"
                                    style={{
                                      width: `${pct}%`,
                                      background: pctColor(pct),
                                    }}
                                  />
                                </div>
                                <span
                                  className="pct-label"
                                  style={{ color: pctColor(pct) }}
                                >
                                  {pct}%
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}

                      {filteredItems.length === 0 && (
                        <tr className="empty-row">
                          <td colSpan={12}>
                            {loading
                              ? "Cargando asistencias…"
                              : "No existen registros para los filtros seleccionados"}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="legend">
                <span className="pill pill-success">A · Asistencia</span>
                <span className="pill pill-warning">D · Descanso</span>
                <span className="pill pill-danger">F · Falta</span>
              </div>

              {/* ---------- Últimos registros ---------- */}

                <div className="row g-3 mt-1">

                  <div className="col-12">

                    <div
                      className={`dashboard-card panel p-3 ${
                        mostrarTodosRegistros ? "is-expanded" : ""
                      }`}
                      role="button"
                      tabIndex={0}
                      onClick={() => setMostrarTodosRegistros((value) => !value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setMostrarTodosRegistros((value) => !value);
                        }
                      }}
                    >

                      <div className="panel-title">

                        🕒 Último registro de guardias

                      </div>

                      {ultimosRegistros.length > 3 && (
                        <div className="dashboard-card-action mb-3">
                          {mostrarTodosRegistros
                            ? "Ver menos"
                            : `Ver todos (${ultimosRegistros.length})`}
                        </div>
                      )}

                      <div className="d-flex flex-wrap gap-2 mb-3">
                          <span className="badge bg-success">
                            🟢 {resumenUltimosRegistros.recientes} recientes
                          </span>
                          <span className="badge bg-warning text-dark">
                            🟠 {resumenUltimosRegistros.atencion} atención
                          </span>
                          <span className="badge bg-danger">
                            🔴 {resumenUltimosRegistros.criticos} críticos
                          </span>
                          <span className="badge bg-secondary">
                            ⚫ {resumenUltimosRegistros.sinRegistros} sin registros
                          </span>
                        </div>

                      {loadingUltimosRegistros ? (

                        <p className="empty-panel">

                          Cargando...

                        </p>

                      ) : ultimosRegistros.length === 0 ? (

                        <p className="empty-panel">

                          No hay registros.

                        </p>

                      ) : (

                        registrosVisibles.map((g) => (

                            <div
                              key={g.id}
                              className="last-register-card compact"
                              style={{
                                borderLeft: `6px solid ${g.color}`
                              }}
                            >

                              <div className="last-register-top">

                                <div>

                                  <div className="last-register-name">
                                    👤 {g.guardia}
                                  </div>

                                  <div className="last-register-subtitle">

                                    <span>{g.numero_empleado}</span>

                                    <span style={{ margin: "0 6px" }}>•</span>

                                    <span>{g.servicio}</span>

                                  </div>

                                </div>

                                <div
                                    className="last-register-status"
                                    style={{
                                        background:g.color
                                    }}
                                >
                                  {g.estado.replace("_", " ")}
                                </div>

                              </div>

                              <div className="last-register-bottom">

                                {g.ultimo_registro ? (

                                  <>
                                    <span className="last-register-date">
                                      📅{" "}
                                      {new Date(g.ultimo_registro).toLocaleString("es-MX")}
                                    </span>

                                    <strong className="last-register-days">
                                      Hace {g.dias} días
                                    </strong>
                                  </>

                                ) : (

                                  <strong className="last-register-days">
                                    Nunca ha registrado
                                  </strong>

                                )}

                              </div>

                            </div>

                          ))

                      )}

                      {ultimosRegistros.length > 3 && (
                        <div className="dashboard-card-footer">
                          {mostrarTodosRegistros
                            ? "Toca la tarjeta para contraer"
                            : `Toca para ver ${ultimosRegistros.length - 3} registros más`}
                        </div>
                      )}

                    </div>

                  </div>

                </div>

              {/* ---------- Ranking + críticos ---------- */}
              <div className="row g-3 mt-1">
                <div className="col-md-6">
                  <div
                    className={`dashboard-card panel p-3 ${
                      mostrarTodosRanking ? "is-expanded" : ""
                    }`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setMostrarTodosRanking((value) => !value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setMostrarTodosRanking((value) => !value);
                      }
                    }}
                  >
                    <div className="panel-title">🏆 Top asistencia</div>
                    {rankingGuardias.length > 3 && (
                      <div className="dashboard-card-action mb-2">
                        {mostrarTodosRanking
                          ? "Ver menos"
                          : `Ver todos (${rankingGuardias.length})`}
                      </div>
                    )}
                    {rankingVisible.map((g, index) => (
                      <div key={g.id} className="panel-row">
                        <span>
                          <span className={`rank-badge ${rankMedal(index)}`}>
                            {index + 1}
                          </span>
                          {g.guardia}
                        </span>
                        <strong style={{ color: pctColor(calcularPorcentaje(g)) }}>
                          {calcularPorcentaje(g)}%
                        </strong>
                      </div>
                    ))}
                    {rankingGuardias.length === 0 && (
                      <p className="text-muted mb-0 small">Sin datos</p>
                    )}
                    {rankingGuardias.length > 3 && (
                      <div className="dashboard-card-footer">
                        {mostrarTodosRanking
                          ? "Toca la tarjeta para contraer"
                          : `Toca para ver ${rankingGuardias.length - 3} registros más`}
                      </div>
                    )}
                  </div>
                </div>

                <div className="col-md-6">
                  <div
                    className={`dashboard-card panel p-3 ${
                      mostrarTodosCriticos ? "is-expanded" : ""
                    }`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setMostrarTodosCriticos((value) => !value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setMostrarTodosCriticos((value) => !value);
                      }
                    }}
                  >
                    <div className="panel-title">🚨 Guardias críticos</div>
                    {guardiasCriticos.length > 3 && (
                      <div className="dashboard-card-action mb-2">
                        {mostrarTodosCriticos
                          ? "Ver menos"
                          : `Ver todos (${guardiasCriticos.length})`}
                      </div>
                    )}
                    {guardiasCriticos.length === 0 ? (
                      <p className="empty-panel mb-0">Sin incidencias</p>
                    ) : (
                      criticosVisibles.map((g) => (
                        <div key={g.id} className="panel-row">
                          <span>
                            <span
                              className="avatar-sm me-2"
                              style={{
                                background: colorForName(g.guardia),
                                display: "inline-flex",
                              }}
                            >
                              {g.guardia.charAt(0).toUpperCase()}
                            </span>
                            {g.guardia}
                          </span>
                          <span className="pill pill-danger">
                            {contarEstado(g, "F")} faltas
                          </span>
                        </div>
                      ))
                    )}
                    {guardiasCriticos.length > 3 && (
                      <div className="dashboard-card-footer">
                        {mostrarTodosCriticos
                          ? "Toca la tarjeta para contraer"
                          : `Toca para ver ${guardiasCriticos.length - 3} registros más`}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* ---------- Cumplimiento por servicio ---------- */}
                <div className="row g-3 mt-1">
                  <div className="col-12">
                    <div
                      className={`dashboard-card panel p-3 ${
                        mostrarTodosServicios ? "is-expanded" : ""
                      }`}
                      role="button"
                      tabIndex={0}
                      onClick={() => setMostrarTodosServicios((value) => !value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setMostrarTodosServicios((value) => !value);
                        }
                      }}
                    >
                      <div className="panel-title">
                        Cumplimiento por servicio
                      </div>
                      {cumplimientoServicios.length > 3 && (
                        <div className="dashboard-card-action mb-2">
                          {mostrarTodosServicios
                            ? "Ver menos"
                            : `Ver todos (${cumplimientoServicios.length})`}
                        </div>
                      )}
                        {cumplimientoServicios.length === 0 ? (
                            <p className="empty-panel mb-0">
                              No hay información disponible.
                            </p>
                          ) : (
                            serviciosVisibles.map((item, index) => {
                              let estado = "Crítico";

                              if (item.porcentaje >= 90) {
                                estado = "Excelente";
                              } else if (item.porcentaje >= 75) {
                                estado = "Bueno";
                              } else if (item.porcentaje >= 50) {
                                estado = "Atención";
                              }

                              const medalla =
                                index === 0
                                  ? "🥇"
                                  : index === 1
                                  ? "🥈"
                                  : index === 2
                                  ? "🥉"
                                  : "📌";

                              return (
                                <div
                                  key={item.servicio}
                                  className="service-row"
                                >
                                  <div className="service-header">

                                    <div>

                                      <div className="service-title">
                                        {medalla} {item.servicio}
                                      </div>

                                      <small
                                        style={{
                                          color: pctColor(item.porcentaje)
                                        }}
                                      >
                                        {estado}
                                      </small>

                                    </div>

                                    <strong
                                      style={{
                                        color: pctColor(item.porcentaje)
                                      }}
                                    >
                                      {item.porcentaje}%
                                    </strong>

                                  </div>

                                  <div className="pct-track">

                                    <div
                                      className="pct-fill"
                                      style={{
                                        width: `${item.porcentaje}%`,
                                        background: pctColor(item.porcentaje)
                                      }}
                                    />

                                  </div>

                                </div>
                              );

                            })
                          )}
                      {cumplimientoServicios.length > 3 && (
                        <div className="dashboard-card-footer">
                          {mostrarTodosServicios
                            ? "Toca la tarjeta para contraer"
                            : `Toca para ver ${cumplimientoServicios.length - 3} servicios más`}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

              
            </div>
          </section>
        </div>
      </div>

      {/* ---------- Modal de detalle ---------- */}
      {guardiaSeleccionado && (
        <div
          className="modal fade show"
          style={{ display: "block", backgroundColor: "rgba(17,20,45,0.45)" }}
          onClick={cerrarDetalle}
        >
          <div
            className="modal-dialog modal-dialog-centered"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-content">
              <div className="modal-header">
                <h5 className="modal-title">Resumen del guardia</h5>
                <button className="btn-close" onClick={cerrarDetalle} />
              </div>

              <div className="modal-body-custom">
                <div className="text-center mb-4">
                  <div
                    className="modal-avatar mx-auto"
                    style={{ background: colorForName(guardiaSeleccionado.guardia) }}
                  >
                    {guardiaSeleccionado.guardia.charAt(0).toUpperCase()}
                  </div>
                  <h4 className="mt-3 mb-1">{guardiaSeleccionado.guardia}</h4>
                  <p className="text-muted mb-2">
                    {guardiaSeleccionado.numero_empleado}
                  </p>
                  {renderEstadoGuardia(guardiaSeleccionado)}
                </div>

                <div className="row g-3 mb-4">
                  <div className="col-6">
                    <div className="info-tile">
                      <small className="d-block mb-1">Turno</small>
                      <strong>{guardiaSeleccionado.jornada}</strong>
                    </div>
                  </div>
                  <div className="col-6">
                    <div className="info-tile">
                      <small className="d-block mb-1">Servicio</small>
                      <strong>{guardiaSeleccionado.servicio}</strong>
                    </div>
                  </div>
                </div>

                <div className="mb-2 fw-semibold small text-muted">
                  Historial de asistencias
                </div>
                <div className="history-list">
                  {historialCargando ? (
                    <div className="history-empty">Cargando historial…</div>
                  ) : historialAsistencias.length === 0 ? (
                    <div className="history-empty">
                      No hay historial disponible para este guardia.
                    </div>
                  ) : (
                    historialAsistencias.map((h, i) => (
                      <div key={i} className="history-row">
                        <span>{h.fecha}</span>
                        <span className={`day-chip ${h.estado}`}>{h.estado}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="modal-footer">
                <button className="btn btn-outline-secondary" onClick={cerrarDetalle}>
                  Cerrar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
