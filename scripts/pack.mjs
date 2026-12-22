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
const PERMISSION_RE = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*$/u;
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;
const ALLOWED_PACKAGE_SUFFIX_RE =
  /\.(?:js|mjs|cjs|css|json|png|jpe?g|webp|gif|woff2|md|txt|svg|ts|tsx|ya?ml)$/iu;
const ALLOWED_PACKAGE_BASENAME_RE = /^(?:licen[cs]e|notice|\.gitignore|\.gitattributes)$/iu;
const FORBIDDEN_GENERATION_FILE = ".host-extension-generation.json";

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_STYLE_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 128 * 1024;
const MAX_SCREENSHOT_BYTES = 512 * 1024;
const MAX_TOTAL_SCREENSHOTS_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_FILES = 10_000;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_BYTES = 20 * 1024 * 1024;

function assertCondition(ok, message) {
  if (!ok) {
    throw new Error(`[pack] ${message}`);
  }
}

function normalizePathKey(relPath) {
  return relPath.normalize("NFC").toLowerCase();
}

function assertPortableRelPath(rel, label) {
  assertCondition(typeof rel === "string" && rel.length > 0, `Invalid ${label}: empty path`);
  assertCondition(!rel.includes("\\") && !rel.startsWith("/"), `Non-portable ${label}: ${rel}`);
  assertCondition(!/[\x00-\x1f\x7f<>"|*]/u.test(rel), `Forbidden characters in ${label}: ${rel}`);
  const segments = rel.split("/");
  assertCondition(segments.length <= 32, `Path exceeds 32 segments for ${label}: ${rel}`);
  for (const seg of segments) {
    assertCondition(
      seg.length > 0 && seg !== "." && seg !== "..",
      `Invalid path segment in ${label}: ${rel}`,
    );
    assertCondition(!/[. ]$/u.test(seg), `Trailing dot/space in ${label}: ${rel}`);
    assertCondition(!RESERVED_NAME_RE.test(seg), `Windows reserved segment in ${label}: ${rel}`);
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

function stripSimpleComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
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
  assertCondition(
    typeof manifest.id === "string" &&
      /^[a-z0-9-]+$/u.test(manifest.id) &&
      !RESERVED_NAME_RE.test(manifest.id),
    "Invalid or reserved manifest.id",
  );
  assertCondition(
    typeof manifest.version === "string" &&
      manifest.version.length <= 128 &&
      SEMVER_RE.test(manifest.version),
    "Invalid manifest.version",
  );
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

  assertCondition(
    typeof manifest.name?.en === "string" &&
      manifest.name.en.trim().length >= 1 &&
      manifest.name.en.length <= 128 &&
      typeof manifest.name?.["zh-CN"] === "string" &&
      manifest.name["zh-CN"].trim().length >= 1 &&
      manifest.name["zh-CN"].length <= 128,
    "manifest.name must include non-empty en and zh-CN (<= 128 chars)",
  );
  assertCondition(
    typeof manifest.description?.en === "string" &&
      typeof manifest.description?.["zh-CN"] === "string" &&
      manifest.description.en.length <= 4096 &&
      manifest.description["zh-CN"].length <= 4096,
    "manifest.description must include en and zh-CN (<= 4096 chars)",
  );
  assertCondition(
    typeof manifest.details?.en === "string" &&
      typeof manifest.details?.["zh-CN"] === "string" &&
      manifest.details.en.length <= 16384 &&
      manifest.details["zh-CN"].length <= 16384,
    "manifest.details must include en and zh-CN (<= 16384 chars)",
  );

  // Validate settingsSchema against CodexHost v0.49+ limits (<= 32 unique keys).
  if (manifest.settingsSchema !== undefined) {
    assertCondition(
      Array.isArray(manifest.settingsSchema) && manifest.settingsSchema.length <= 32,
      "manifest.settingsSchema must be an array of at most 32 entries",
    );
    const seenKeys = new Set();
    for (const item of manifest.settingsSchema) {
      assertCondition(typeof item?.key === "string" && item.key.trim().length > 0, "Invalid settingsSchema key");
      assertCondition(!seenKeys.has(item.key), `Duplicate settingsSchema key: ${item.key}`);
      seenKeys.add(item.key);
    }
  }

  // Validate optional permissions against CodexHost v0.50–v0.55+ hostExtensionManifestV2Schema.
  if (manifest.permissions !== undefined) {
    assertCondition(
      Array.isArray(manifest.permissions) && manifest.permissions.length <= 16,
      "manifest.permissions must be an array of at most 16 entries",
    );
    const seenPerms = new Set();
    for (const perm of manifest.permissions) {
      assertCondition(
        typeof perm === "string" && perm.length >= 1 && perm.length <= 128 && PERMISSION_RE.test(perm),
        `Invalid manifest permission: ${perm}`,
      );
      assertCondition(!seenPerms.has(perm), `Duplicate manifest permission: ${perm}`);
      seenPerms.add(perm);
    }
  }

  // Validate surface entries against CodexHost v0.55 hostExtensionManifestV2Schema.
  const frontendEntries = [];
  if (manifest.web) {
    assertCondition(manifest.web.apiVersion === 1, "manifest.web.apiVersion must be 1");
    if (manifest.web.entry) {
      assertPortableRelPath(manifest.web.entry, "web.entry");
      assertCondition(manifest.web.entry.endsWith(".mjs"), "manifest.web.entry must end with .mjs");
      frontendEntries.push(manifest.web.entry);
    }
    if (manifest.web.style) {
      assertPortableRelPath(manifest.web.style, "web.style");
      assertCondition(manifest.web.style.endsWith(".css"), "manifest.web.style must end with .css");
    }
  }
  if (manifest.page) {
    assertCondition(manifest.page.apiVersion === 1, "manifest.page.apiVersion must be 1");
    assertPortableRelPath(manifest.page.entry, "page.entry");
    assertCondition(manifest.page.entry.endsWith(".mjs"), "manifest.page.entry must end with .mjs");
    frontendEntries.push(manifest.page.entry);
    if (manifest.page.style) {
      assertPortableRelPath(manifest.page.style, "page.style");
      assertCondition(manifest.page.style.endsWith(".css"), "manifest.page.style must end with .css");
    }
  }
  if (manifest.backend) {
    assertCondition(manifest.backend.apiVersion === 1, "manifest.backend.apiVersion must be 1");
    assertPortableRelPath(manifest.backend.entry, "backend.entry");
    assertCondition(manifest.backend.entry.endsWith(".mjs"), "manifest.backend.entry must end with .mjs");
    const backendKey = normalizePathKey(manifest.backend.entry);
    for (const fe of frontendEntries) {
      assertCondition(
        normalizePathKey(fe) !== backendKey,
        `backend.entry (${manifest.backend.entry}) cannot match frontend entry (${fe})`,
      );
    }
  }

  // Verify icon and screenshots exist, match valid image magic, and fit size budgets.
  assertPortableRelPath(manifest.icon, "icon");
  const iconPath = path.join(root, manifest.icon);
  assertCondition(existsSync(iconPath), `Missing icon file: ${manifest.icon}`);
  const iconBuf = readFileSync(iconPath);
  assertCondition(iconBuf.length <= MAX_ICON_BYTES, `Icon exceeds ${MAX_ICON_BYTES} bytes`);
  assertCondition(hasValidImageMagic(iconBuf), `Icon ${manifest.icon} is not a valid PNG/JPEG/WebP image`);

  assertCondition(Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0, "Missing screenshots");
  let totalScreenshotsBytes = 0;
  for (const rel of manifest.screenshots) {
    assertPortableRelPath(rel, "screenshot");
    const abs = path.join(root, rel);
    assertCondition(existsSync(abs), `Missing screenshot file: ${rel}`);
    const buf = readFileSync(abs);
    assertCondition(buf.length <= MAX_SCREENSHOT_BYTES, `Screenshot ${rel} exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
    assertCondition(hasValidImageMagic(buf), `Screenshot ${rel} is not a valid PNG/JPEG/WebP image`);
    totalScreenshotsBytes += buf.length;
  }
  assertCondition(
    totalScreenshotsBytes <= MAX_TOTAL_SCREENSHOTS_BYTES,
    `Total screenshots size (${totalScreenshotsBytes} bytes) exceeds ${MAX_TOTAL_SCREENSHOTS_BYTES} bytes`,
  );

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
    const files = collectFiles(
      path.join(root, dirName),
      (_full, name) => name.endsWith(".mjs") || name.endsWith(".js") || name.endsWith(".cjs"),
    );
    for (const file of files) {
      const rel = path.relative(root, file);
      const rawBuf = readFileSync(file);
      assertCondition(rawBuf.length <= MAX_SCRIPT_BYTES, `${rel} exceeds ${MAX_SCRIPT_BYTES} bytes`);
      const stripped = stripSimpleComments(rawBuf.toString("utf8"));
      for (const { re, label } of forbiddenPatterns) {
        assertCondition(!re.test(stripped), `Forbidden runtime construct (${label}) found in ${rel}`);
      }
      // Codex Desktop surface linker prohibits dynamic import() and bare package specifiers in frontend ESM.
      if (dirName === "page" || dirName === "shared" || dirName === "web") {
        assertCondition(!/\bimport\s*\(/u.test(stripped), `Dynamic import() is not allowed in browser/desktop bundle: ${rel}`);
        for (const match of stripped.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gu)) {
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

function auditPackagedTree(baseDir) {
  const seenKeys = new Set();
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(baseDir, full).replace(/\\/gu, "/");
      assertPortableRelPath(rel, "packaged file");
      const key = normalizePathKey(rel);
      assertCondition(!seenKeys.has(key), `Case/NFC duplicate path in package: ${rel}`);
      seenKeys.add(key);

      if (entry.isDirectory()) {
        walk(full);
      } else {
        fileCount += 1;
        assertCondition(fileCount <= MAX_PACKAGE_FILES, `Package exceeds ${MAX_PACKAGE_FILES} files`);
        assertCondition(
          key !== FORBIDDEN_GENERATION_FILE &&
            (ALLOWED_PACKAGE_SUFFIX_RE.test(rel) || ALLOWED_PACKAGE_BASENAME_RE.test(entry.name)),
          `Disallowed file in CodexHost v0.49+ extension package: ${rel}`,
        );
        const size = statSync(full).size;
        totalBytes += size;
        assertCondition(totalBytes <= MAX_UNPACKED_BYTES, `Unpacked package exceeds ${MAX_UNPACKED_BYTES} bytes`);
      }
    }
  }

  walk(baseDir);
  return { fileCount, totalBytes };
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

const { fileCount, totalBytes } = auditPackagedTree(pkgDir);

const zipName = `${manifest.id}-v${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
execFileSync("zip", ["-rq", zipPath, "."], { cwd: pkgDir, stdio: "inherit" });

const zipBuf = readFileSync(zipPath);
const zipSize = zipBuf.length;
assertCondition(zipSize > 0 && zipSize <= MAX_ZIP_BYTES, `Packed zip size out of bounds: ${zipSize} bytes`);
const sha256 = createHash("sha256").update(zipBuf).digest("hex");
const iconSize = statSync(path.join(pkgDir, manifest.icon)).size;
console.log(
  `Packed ${zipPath} (${zipSize} bytes, ${fileCount} files / ${totalBytes} unpacked bytes, icon ${iconSize} bytes, sha256 ${sha256}, v0.55 schema OK)`,
);
