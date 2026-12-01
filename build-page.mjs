// Erzeugt src/page.js aus src/page.html (nach Änderungen an page.html ausführen: node build-page.mjs)
import { readFileSync, writeFileSync } from "node:fs";
const html = readFileSync(new URL("./src/page.html", import.meta.url), "utf8");
writeFileSync(new URL("./src/page.js", import.meta.url), "// automatisch erzeugt aus page.html\nexport const PAGE = " + JSON.stringify(html) + ";\n");
