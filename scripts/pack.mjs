import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const pkgDir = path.join(distDir, "package");

const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
if (manifest.manifestVersion !== 2 || !manifest.id || !manifest.version) {
  throw new Error("Invalid manifest.json");
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });

const copyTargets = [
  "manifest.json",
  "README.md",
  "LICENSE",
  "licenses",
  "assets",
  "backend",
  "shared",
  "web",
  "page",
];
for (const rel of copyTargets) {
  cpSync(path.join(root, rel), path.join(pkgDir, rel), { recursive: true });
}

const zipName = `${manifest.id}-v${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
execFileSync("zip", ["-rq", zipPath, "."], { cwd: pkgDir, stdio: "inherit" });

const zipSize = statSync(zipPath).size;
const iconSize = statSync(path.join(pkgDir, manifest.icon)).size;
console.log(`Packed ${zipPath} (${zipSize} bytes, icon ${iconSize} bytes)`);
