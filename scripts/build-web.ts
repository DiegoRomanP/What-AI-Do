import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outDir = join(root, "dist", "web");
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "web", "src", "main.ts")],
  outdir: outDir,
  naming: "app.js",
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

copyFileSync(join(root, "web", "index.html"), join(outDir, "index.html"));
copyFileSync(join(root, "web", "styles.css"), join(outDir, "styles.css"));

console.log(`[build:web] Built web viewer to ${outDir}`);
