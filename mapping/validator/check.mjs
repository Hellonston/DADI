import { integration } from "./integrations/definition.mjs";
import fs from "fs";
const d = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
try { integration(d); console.log("VÁLIDA según definition.mjs del equipo:", d.id, Object.keys(d.operations).length, "operations"); }
catch (e) { console.log("RECHAZADA:", e.message); process.exit(1); }
