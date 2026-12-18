import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import AdminDocumentsView from "../src/components/AdminDocumentsView";
import "./main.css";

/* Página que el panel anterior (admin.jlbservicios.com) muestra en un iframe.
   Recibe la sesión del panel por postMessage; nunca la guarda. */
const API_URL = import.meta.env.VITE_API_URL || "https://api.jlbservicios.com";

function DocumentosPanel() {
  const [token, setToken] = useState("");

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== window.parent) return;
      if (event.data?.type === "jlbs-docs-token") setToken(String(event.data.token || ""));
    };
    window.addEventListener("message", onMessage);
    if (window.parent !== window) {
      window.parent.postMessage({ type: "jlbs-docs-ready" }, window.location.origin);
    }
    return () => window.removeEventListener("message", onMessage);
  }, []);

  if (!token) {
    return (
      <p className="p-12 text-center text-slate-500">
        {window.parent === window
          ? "Abre esta sección desde el panel administrativo."
          : "Cargando documentos..."}
      </p>
    );
  }

  return <AdminDocumentsView apiUrl={API_URL} token={token} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DocumentosPanel />
  </StrictMode>,
);
