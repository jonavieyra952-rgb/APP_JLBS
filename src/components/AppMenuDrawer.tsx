import { useEffect } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronRight, FolderOpen, LogOut, Settings, ShieldCheck, X } from "lucide-react";
import { cn } from "../lib/utils";

type Props = {
  open: boolean;
  onClose: () => void;
  userName: string;
  roleLabel: string;
  logoSrc: string;
  showDocuments: boolean;
  documentsPending?: number;
  documentsCaption?: string;
  onOpenPrivacy: () => void;
  onOpenDocuments: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
};

type Item = {
  key: string;
  icon: typeof ShieldCheck;
  iconClass: string;
  title: string;
  caption: string;
  badge?: number;
  onClick: () => void;
};

export default function AppMenuDrawer({
  open,
  onClose,
  userName,
  roleLabel,
  logoSrc,
  showDocuments,
  documentsPending = 0,
  documentsCaption,
  onOpenPrivacy,
  onOpenDocuments,
  onOpenSettings,
  onLogout,
}: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const go = (action: () => void) => () => {
    onClose();
    action();
  };

  const items: Item[] = [
    {
      key: "privacy",
      icon: ShieldCheck,
      iconClass: "bg-slate-900 text-[#0dcaf2]",
      title: "Aviso de privacidad",
      caption: "Términos, datos que se usan y tus derechos",
      onClick: go(onOpenPrivacy),
    },
    ...(showDocuments
      ? [
          {
            key: "documents",
            icon: FolderOpen,
            iconClass: "bg-cyan-50 text-cyan-700",
            title: "Mis documentos",
            caption: documentsCaption || "Sube y consulta tu expediente",
            badge: documentsPending,
            onClick: go(onOpenDocuments),
          },
        ]
      : []),
    {
      key: "settings",
      icon: Settings,
      iconClass: "bg-slate-100 text-slate-700",
      title: "Ajustes",
      caption: "Cuenta, permisos y versión de la app",
      onClick: go(onOpenSettings),
    },
  ];

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[60]">
          <motion.button
            type="button"
            aria-label="Cerrar menú"
            className="absolute inset-0 bg-slate-950/50"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />

          <motion.aside
            role="dialog"
            aria-modal="true"
            aria-label="Menú"
            className="absolute top-0 right-0 h-full w-[85%] max-w-xs bg-slate-50 shadow-2xl flex flex-col"
            style={{
              paddingTop: "env(safe-area-inset-top, 0px)",
              paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }}
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "tween", duration: 0.22 }}
          >
            <div className="bg-slate-900 text-white px-5 pt-6 pb-5">
              <div className="flex items-start justify-between gap-3">
                <img
                  src={logoSrc}
                  alt="JLBS"
                  className="w-12 h-12 rounded-2xl object-contain bg-white p-1"
                />
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Cerrar menú"
                  className="w-10 h-10 rounded-2xl bg-white/10 flex items-center justify-center"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="mt-4 text-lg font-extrabold leading-tight truncate">
                {userName || "Usuario"}
              </div>
              <div className="mt-1 inline-flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-widest text-[#0dcaf2]">
                <span className="w-2 h-2 rounded-full bg-[#0dcaf2]" />
                {roleLabel}
              </div>
            </div>

            <nav className="flex-1 overflow-y-auto p-4 space-y-2">
              {items.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.onClick}
                    className="w-full bg-white rounded-2xl border border-slate-100 shadow-sm p-3.5 flex items-center gap-3 text-left active:scale-[0.99] transition"
                  >
                    <div
                      className={cn(
                        "w-11 h-11 rounded-2xl flex items-center justify-center shrink-0",
                        item.iconClass,
                      )}
                    >
                      <Icon className="w-5 h-5" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-extrabold text-slate-900">{item.title}</div>
                      <div className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                        {item.caption}
                      </div>
                    </div>
                    {item.badge ? (
                      <span className="min-w-6 h-6 px-2 rounded-full bg-red-500 text-white text-[10px] font-extrabold inline-flex items-center justify-center">
                        {item.badge}
                      </span>
                    ) : null}
                    <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
                  </button>
                );
              })}
            </nav>

            <div className="p-4 border-t border-slate-200">
              <button
                type="button"
                onClick={go(onLogout)}
                className="w-full py-3.5 rounded-2xl bg-red-50 text-red-600 font-extrabold text-xs border border-red-100 inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-4 h-4" />
                CERRAR SESIÓN
              </button>
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}
