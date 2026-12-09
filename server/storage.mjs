import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_REFERENCE_IMAGES = 8;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export function extensionFromMime(mime) {
  const clean = String(mime || "").toLowerCase().split(";")[0].trim();
  switch (clean) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/avif":
      return "avif";
    default:
      return "png";
  }
}

export function mimeFromExtension(fileName) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".avif":
      return "image/avif";
    case ".png":
      return "image/png";
    default:
      return "application/octet-stream";
  }
}

// Strict magic-byte allowlist only — never trust client-declared MIME (prevents SVG Stored XSS).
export function detectImageMime(buffer) {
  if (!buffer || buffer.length < 4) return "";
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    buffer.length >= 6 &&
    (buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buffer.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return "";
}

function sanitizeFileSegment(name) {
  return String(name || "image")
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64) || "image";
}

function writeAtomic(targetPath, bytes) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function dirSizeBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      total += await dirSizeBytes(full);
    } else if (ent.isFile()) {
      try {
        const st = await fs.promises.stat(full);
        total += st.size;
      } catch {
        // ignore concurrent deletion
      }
    }
  }
  return total;
}

async function fileSizeBytes(filePath) {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export function createStorage(dataDir) {
  const rootDir = path.resolve(dataDir);
  const uploadsDir = path.join(rootDir, "uploads");
  const refsDir = path.join(rootDir, "job_refs");
  const outputsDir = path.join(rootDir, "outputs");
  const exportsDir = path.join(rootDir, "exports");

  for (const dir of [rootDir, uploadsDir, refsDir, outputsDir, exportsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  function resolveInside(baseDir, relPath) {
    const clean = path.normalize(String(relPath || "").replace(/\\/g, "/"));
    if (!clean || clean === "." || clean.startsWith("..") || path.isAbsolute(clean)) {
      throw new Error("无效文件路径");
    }
    const full = path.resolve(baseDir, clean);
    const rel = path.relative(baseDir, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("文件路径越界");
    }
    return full;
  }

  return {
    rootDir,
    uploadsDir,
    refsDir,
    outputsDir,
    exportsDir,

    saveUpload({ originalName, bytes }) {
      if (!bytes || bytes.length === 0) {
        throw new Error("上传图片内容为空");
      }
      if (bytes.length > MAX_UPLOAD_BYTES) {
        throw new Error(`单张参考图不能超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`);
      }
      const detectedMime = detectImageMime(bytes);
      if (!detectedMime) {
        throw new Error("仅支持真实 PNG、JPEG、WebP、GIF 或 AVIF 图片");
      }
      const id = `ref_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
      const ext = extensionFromMime(detectedMime);
      const fileName = `${id}.${ext}`;
      const absPath = resolveInside(uploadsDir, fileName);
      writeAtomic(absPath, bytes);
      return {
        id,
        originalName: String(originalName || fileName).slice(0, 180),
        fileName,
        mime: detectedMime,
        size: bytes.length,
        createdAt: new Date().toISOString(),
      };
    },

    resolveUploadPath(fileName) {
      return resolveInside(uploadsDir, fileName);
    },

    deleteUploadFile(fileName) {
      try {
        const abs = resolveInside(uploadsDir, fileName);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch {
        // ignore missing files
      }
    },

    snapshotReferences(taskId, sources) {
      const taskRefDir = resolveInside(refsDir, taskId);
      fs.mkdirSync(taskRefDir, { recursive: true });
      const snapshots = [];
      try {
        for (let i = 0; i < sources.length; i += 1) {
          const src = sources[i];
          const bytes = fs.readFileSync(src.absPath);
          const mime = detectImageMime(bytes) || src.mime || "image/png";
          const ext = extensionFromMime(mime);
          const fileName = `${String(i + 1).padStart(2, "0")}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
          const destAbs = resolveInside(taskRefDir, fileName);
          writeAtomic(destAbs, bytes);
          snapshots.push({
            index: i,
            uploadId: src.uploadId || "",
            originalName: src.originalName || fileName,
            relPath: `${taskId}/${fileName}`,
            mime,
            size: bytes.length,
          });
        }
        return snapshots;
      } catch (err) {
        try {
          fs.rmSync(taskRefDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    },

    resolveRefPath(relPath) {
      return resolveInside(refsDir, relPath);
    },

    deleteTaskReferences(taskId) {
      try {
        const dir = resolveInside(refsDir, taskId);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },

    saveOutputImage(taskId, index, bytes, mime) {
      const detectedMime = detectImageMime(bytes) || (String(mime || "").startsWith("image/") && mime !== "image/svg+xml" ? mime : "image/png");
      const ext = extensionFromMime(detectedMime);
      const dateDir = new Date().toISOString().slice(0, 10);
      const fileName = `${taskId}_${String(index + 1).padStart(2, "0")}.${ext}`;
      const relPath = `${dateDir}/${fileName}`;
      const absPath = resolveInside(outputsDir, relPath);
      writeAtomic(absPath, bytes);
      return {
        relPath,
        fileName,
        absPath,
        mime: detectedMime,
        bytes: bytes.length,
      };
    },

    resolveOutputPath(relPath) {
      return resolveInside(outputsDir, relPath);
    },

    deleteOutputFiles(relPaths) {
      for (const rel of relPaths || []) {
        if (!rel) continue;
        try {
          const abs = resolveInside(outputsDir, rel);
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } catch {
          // ignore
        }
      }
    },

    async exportOutputImage({ relPath, mime, prompt, taskId, index }) {
      const srcAbs = resolveInside(outputsDir, relPath);
      try {
        const st = await fs.promises.stat(srcAbs);
        if (!st.isFile()) throw new Error("not file");
      } catch {
        const err = new Error("原图文件不存在");
        err.status = 404;
        throw err;
      }
      const ext = extensionFromMime(mime || mimeFromExtension(relPath));
      const slug = sanitizeFileSegment(prompt).slice(0, 36);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const exportName = `${stamp}_${slug}_${taskId.slice(-6)}_${index + 1}.${ext}`;
      const destAbs = resolveInside(exportsDir, exportName);
      await fs.promises.copyFile(srcAbs, destAbs);
      return {
        fileName: exportName,
        path: destAbs,
      };
    },

    async getUsage() {
      const [outputsBytes, uploadsBytes, refsBytes, exportsBytes, dbMain, dbWal, dbShm] = await Promise.all([
        dirSizeBytes(outputsDir),
        dirSizeBytes(uploadsDir),
        dirSizeBytes(refsDir),
        dirSizeBytes(exportsDir),
        fileSizeBytes(path.join(rootDir, "workbench.sqlite")),
        fileSizeBytes(path.join(rootDir, "workbench.sqlite-wal")),
        fileSizeBytes(path.join(rootDir, "workbench.sqlite-shm")),
      ]);
      const dbBytes = dbMain + dbWal + dbShm;
      return {
        totalBytes: outputsBytes + uploadsBytes + refsBytes + exportsBytes + dbBytes,
        outputsBytes,
        uploadsBytes,
        refsBytes,
        exportsBytes,
        dbBytes,
      };
    },
  };
}
