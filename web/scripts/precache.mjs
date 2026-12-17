// Runs after `vite build`: writes the list of files to save for offline use, and a version stamp, into dist/sw.js.
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";

const dist = process.argv[2] ?? "dist";
const skip = new Set(["sw.js"]);
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (!skip.has(name) && !name.endsWith(".map")) files.push(p);
  }
})(dist);

const urls = files.map((f) => "/" + relative(dist, f).split(sep).join("/")).sort();
if (!urls.includes("/index.html")) throw new Error(`No index.html in ${dist}; run the build first.`);
// "/" serves index.html; precache it under "/" and don't store the same page twice.
const list = ["/", ...urls.filter((u) => u !== "/index.html")];

const hash = createHash("sha256");
for (const f of files.sort()) hash.update(f).update(readFileSync(f));
const version = hash.digest("hex").slice(0, 12);

const swPath = join(dist, "sw.js");
const sw = readFileSync(swPath, "utf8");
if (!sw.includes("/*__PRECACHE__*/") || !sw.includes("__VERSION__")) throw new Error("dist/sw.js doesn't have the placeholders.");
writeFileSync(swPath, sw.replace("/*__PRECACHE__*/[\"/\"]", JSON.stringify(list)).replace("__VERSION__", version));
console.log(`Offline cache: ${list.length} files, version ${version}`);
