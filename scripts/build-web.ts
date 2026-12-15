import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outDir = join(root, "dist", "web");
mkdirSync(outDir, { recursive: true });

// Each page bundles separately so its script keeps a stable name.
const bundles = [
  ["main.ts", "app.js"],
  ["sessions.ts", "sessions.js"],
] as const;

for (const [entry, naming] of bundles) {
  const result = await Bun.build({
    entrypoints: [join(root, "web", "src", entry)],
    outdir: outDir,
    naming,
    target: "browser",
    minify: false,
    sourcemap: "external",
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }
}

for (const file of ["index.html", "sessions.html", "styles.css"]) {
  copyFileSync(join(root, "web", file), join(outDir, file));
}

console.log(`[build:web] Built web viewer to ${outDir}`);
