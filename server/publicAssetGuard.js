"use strict";

/**
 * publicAssetGuard.js — Self-healing guard for critical browser assets.
 *
 * If an editor save abort, extension host crash, or external watcher ever
 * truncates a critical file in `public/` (e.g. `js/app.js` flushed to 0 bytes),
 * restore it atomically from the intact `frontend/public/` mirror so the
 * dashboard cannot silently hang at 78% waiting for an empty script.
 */

const fs = require("fs");
const path = require("path");

const CRITICAL_PUBLIC_ASSETS = Object.freeze([
  "js/app.js",
  "css/style.css",
  "index.html",
]);

const MIN_VALID_ASSET_BYTES = 1024;

function _isAsarPath(p) {
  return typeof p === "string" && /\.asar(?:[\\/]|$)/i.test(p);
}

function _safeSize(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : -1;
  } catch (_) {
    return -1;
  }
}

function repairTruncatedPublicAsset(publicDir, mirrorDir, relPath, opts = {}) {
  const minBytes = Number(opts.minBytes) > 0 ? Number(opts.minBytes) : MIN_VALID_ASSET_BYTES;
  const normalizedRel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!publicDir || !mirrorDir || !normalizedRel) {
    return { repaired: false, relPath: normalizedRel, reason: "invalid_args" };
  }
  if (_isAsarPath(publicDir) || _isAsarPath(mirrorDir)) {
    return { repaired: false, relPath: normalizedRel, reason: "asar_skip" };
  }

  const pubPath = path.resolve(publicDir, normalizedRel);
  const mirPath = path.resolve(mirrorDir, normalizedRel);
  const absPubRoot = path.resolve(publicDir);
  const absMirRoot = path.resolve(mirrorDir);
  if (
    !pubPath.startsWith(absPubRoot + path.sep) ||
    !mirPath.startsWith(absMirRoot + path.sep)
  ) {
    return { repaired: false, relPath: normalizedRel, reason: "path_traversal" };
  }

  const pubSize = _safeSize(pubPath);
  if (pubSize >= minBytes) {
    return { repaired: false, relPath: normalizedRel, reason: "intact", bytes: pubSize };
  }

  const mirSize = _safeSize(mirPath);
  if (mirSize < minBytes) {
    return { repaired: false, relPath: normalizedRel, reason: "mirror_unavailable", bytes: pubSize };
  }

  try {
    fs.mkdirSync(path.dirname(pubPath), { recursive: true });
    const tmpPath = `${pubPath}.heal-${process.pid}-${Date.now()}.tmp`;
    try {
      fs.copyFileSync(mirPath, tmpPath);
      fs.renameSync(tmpPath, pubPath);
    } catch (_) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (__) {}
      fs.copyFileSync(mirPath, pubPath);
    }
    const restoredSize = _safeSize(pubPath);
    if (restoredSize >= minBytes) {
      const logger = opts.log === null ? null : (typeof opts.log === "function" ? opts.log : console.warn);
      if (logger) {
        logger(
          `[asset-guard] WARNING: ${normalizedRel} was truncated (${pubSize < 0 ? "missing" : `${pubSize} bytes`}) — auto-restored (${restoredSize} bytes) from frontend/public mirror.`,
        );
      }
      return { repaired: true, relPath: normalizedRel, oldBytes: pubSize, bytes: restoredSize, path: pubPath };
    }
    return { repaired: false, relPath: normalizedRel, reason: "restore_incomplete", bytes: restoredSize };
  } catch (err) {
    return { repaired: false, relPath: normalizedRel, reason: "copy_error", error: err?.message || String(err) };
  }
}

function repairAllCriticalPublicAssets(publicDir, mirrorDir, opts = {}) {
  const results = [];
  for (const rel of CRITICAL_PUBLIC_ASSETS) {
    results.push(repairTruncatedPublicAsset(publicDir, mirrorDir, rel, opts));
  }
  return results;
}

module.exports = {
  CRITICAL_PUBLIC_ASSETS,
  MIN_VALID_ASSET_BYTES,
  repairTruncatedPublicAsset,
  repairAllCriticalPublicAssets,
};
