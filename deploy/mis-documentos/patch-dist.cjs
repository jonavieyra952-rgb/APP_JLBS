// Agrega /api/guard-documents a dist/server.js (JS compilado). Idempotente.
const fs = require("fs");
const file = process.argv[2];
let src = fs.readFileSync(file, "utf8");
if (src.includes('require("./routes/guardDocuments")')) {
  console.log("server.js ya tenia la ruta; sin cambios.");
  process.exit(0);
}
const imp = /^const emergencies_1 = __importDefault\(require\("\.\/routes\/emergencies"\)\);$/m;
const mnt = /^app\.use\("\/api\/photo-verification", /m;
const count = (re) => (src.match(new RegExp(re.source, "gm")) || []).length;
if (count(imp) !== 1 || count(mnt) !== 1) {
  console.error(`No encontre los puntos de insercion (import: ${count(imp)}, ruta: ${count(mnt)}). Sin cambios.`);
  process.exit(1);
}
src = src.replace(imp, (m) => m + '\nconst guardDocuments_1 = __importDefault(require("./routes/guardDocuments"));');
src = src.replace(mnt, (m) => 'app.use("/api/guard-documents", guardDocuments_1.default);\n' + m);
fs.writeFileSync(file, src);
console.log("server.js actualizado con /api/guard-documents.");
