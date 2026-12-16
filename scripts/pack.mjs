import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const pkgDir = path.join(distDir, "package");

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_ICON_BYTES = 128 * 1024;
const MAX_SCREENSHOT_BYTES = 512 * 1024;
const MAX_STYLE_BYTES = 256 * 1024;
const MAX_ZIP_BYTES = 20 * 1024 * 1024;

function assertCondition(ok, message) {
  if (!ok) {
    throw new Error(`[pack] ${message}`);
  }
}

function hasValidImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return true;
  }
  return false;
}

function collectFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function validateManifestAndPackage() {
  const manifestRaw = readFileSync(path.join(root, "manifest.json"), "utf8");
  assertCondition(
    Buffer.byteLength(manifestRaw, "utf8") <= MAX_MANIFEST_BYTES,
    `manifest.json exceeds ${MAX_MANIFEST_BYTES} bytes`,
  );
  const manifest = JSON.parse(manifestRaw);
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

  assertCondition(manifest.manifestVersion === 2, "manifest.json must have manifestVersion === 2");
  assertCondition(typeof manifest.id === "string" && /^[a-z0-9-]+$/u.test(manifest.id), "Invalid manifest.id");
  assertCondition(typeof manifest.version === "string" && SEMVER_RE.test(manifest.version), "Invalid manifest.version");
  assertCondition(
    manifest.version === pkg.version,
    `Version mismatch: manifest.json (${manifest.version}) !== package.json (${pkg.version})`,
  );

  const mcpSource = readFileSync(path.join(root, "backend", "mcp-server.mjs"), "utf8");
  const versionMatch = /SERVER_INFO\s*=\s*\{[\s\S]*?version:\s*"([^"]+)"/u.exec(mcpSource);
  assertCondition(
    versionMatch && versionMatch[1] === manifest.version,
    `Version mismatch: backend/mcp-server.mjs SERVER_INFO.version (${versionMatch?.[1] ?? "missing"}) !== manifest.version (${manifest.version})`,
  );

  assertCondition(manifest.name?.en && manifest.name?.["zh-CN"], "manifest.name must include en and zh-CN");
  assertCondition(
    manifest.description?.en && manifest.description?.["zh-CN"],
    "manifest.description must include en and zh-CN",
  );
  assertCondition(
    manifest.description.en.length <= 4096 && manifest.description["zh-CN"].length <= 4096,
    "manifest.description exceeds 4096 characters",
  );
  assertCondition(
    manifest.details?.en && manifest.details?.["zh-CN"],
    "manifest.details must include en and zh-CN",
  );
  assertCondition(
    manifest.details.en.length <= 16384 && manifest.details["zh-CN"].length <= 16384,
    "manifest.details exceeds 16384 characters",
  );

  // Verify icon and screenshots exist, match valid image magic, and fit size budgets.
  const iconPath = path.join(root, manifest.icon);
  assertCondition(existsSync(iconPath), `Missing icon file: ${manifest.icon}`);
  const iconBuf = readFileSync(iconPath);
  assertCondition(iconBuf.length <= MAX_ICON_BYTES, `Icon exceeds ${MAX_ICON_BYTES} bytes`);
  assertCondition(hasValidImageMagic(iconBuf), `Icon ${manifest.icon} is not a valid PNG/JPEG/WebP image`);

  assertCondition(Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0, "Missing screenshots");
  for (const rel of manifest.screenshots) {
    const abs = path.join(root, rel);
    assertCondition(existsSync(abs), `Missing screenshot file: ${rel}`);
    const buf = readFileSync(abs);
    assertCondition(buf.length <= MAX_SCREENSHOT_BYTES, `Screenshot ${rel} exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
    assertCondition(hasValidImageMagic(buf), `Screenshot ${rel} is not a valid PNG/JPEG/WebP image`);
  }

  return manifest;
}

function runStaticSafetyChecks() {
  const runtimeDirs = ["backend", "shared", "web", "page"];
  const forbiddenPatterns = [
    { re: /\beval\s*\(/u, label: "eval()" },
    { re: /\bnew\s+Function\s*\(/u, label: "new Function()" },
    { re: /["'](?:node:)?child_process["']/u, label: "child_process import" },
  ];

  for (const dirName of runtimeDirs) {
    const files = collectFiles(path.join(root, dirName), (_full, name) => name.endsWith(".mjs") || name.endsWith(".js"));
    for (const file of files) {
      const rel = path.relative(root, file);
      const src = readFileSync(file, "utf8");
      for (const { re, label } of forbiddenPatterns) {
        assertCondition(!re.test(src), `Forbidden runtime construct (${label}) found in ${rel}`);
      }
      // Codex Desktop page/shared bundler prohibits dynamic import() and bare package specifiers.
      if (dirName === "page" || dirName === "shared" || dirName === "web") {
        assertCondition(!/\bimport\s*\(/u.test(src), `Dynamic import() is not allowed in browser/desktop bundle: ${rel}`);
        for (const match of src.matchAll(/\b(?:import|export)\b[^;\n]*?\bfrom\s+["']([^"']+)["']/gu)) {
          const spec = match[1];
          assertCondition(
            spec.startsWith("./") || spec.startsWith("../"),
            `Bare module specifier "${spec}" is not allowed in ${rel}`,
          );
        }
      }
    }
  }

  for (const cssRel of ["web/style.css", "page/style.css"]) {
    const cssPath = path.join(root, cssRel);
    assertCondition(existsSync(cssPath), `Missing stylesheet: ${cssRel}`);
    const cssBuf = readFileSync(cssPath);
    assertCondition(cssBuf.length <= MAX_STYLE_BYTES, `${cssRel} exceeds ${MAX_STYLE_BYTES} bytes`);
    const css = cssBuf.toString("utf8");
    assertCondition(!/@import\b/iu.test(css), `CSS @import is not allowed in ${cssRel}`);
  }
}

const manifest = validateManifestAndPackage();
runStaticSafetyChecks();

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
  const srcPath = path.join(root, rel);
  assertCondition(existsSync(srcPath), `Missing required package entry: ${rel}`);
  cpSync(srcPath, path.join(pkgDir, rel), {
    recursive: true,
    filter: (source) => {
      const base = path.basename(source);
      return base !== ".DS_Store" && !base.startsWith("._");
    },
  });
}

const zipName = `${manifest.id}-v${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
execFileSync("zip", ["-rq", zipPath, "."], { cwd: pkgDir, stdio: "inherit" });

const zipBuf = readFileSync(zipPath);
const zipSize = zipBuf.length;
assertCondition(zipSize > 0 && zipSize <= MAX_ZIP_BYTES, `Packed zip size out of bounds: ${zipSize} bytes`);
const sha256 = createHash("sha256").update(zipBuf).digest("hex");
const iconSize = statSync(path.join(pkgDir, manifest.icon)).size;
console.log(`Packed ${zipPath} (${zipSize} bytes, icon ${iconSize} bytes, sha256 ${sha256})`);
