import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AttachmentBuilder } from "discord.js";

const DROP_IMAGES_DIR_NAME = "drop-images";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const MAX_IMAGE_REDIRECTS = 5;
const ALLOWED_IMAGE_EXTENSIONS = Object.freeze(["png", "jpg", "gif", "webp"]);
const DISCORD_UPLOAD_FILE_TYPES = Object.freeze([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

class DropImageError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "DropImageError";
  }
}

function detectImageExtension(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "gif";
  }

  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }

  return null;
}

function isBlockedIpv4(ip) {
  const match = String(ip || "").match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return true;
  }
  return false;
}

function extractMappedIpv4FromIpv6(lower) {
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedIp(rawIp) {
  const lower = String(rawIp || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .split("%")[0];
  if (!lower) return true;
  const version = net.isIP(lower);
  if (version === 4) {
    return isBlockedIpv4(lower);
  }
  if (version === 6) {
    if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") {
      return true;
    }
    const mapped = extractMappedIpv4FromIpv6(lower);
    if (mapped) {
      return isBlockedIpv4(mapped);
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if (
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return false;
}

function isBlockedHostname(hostname) {
  const lower = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (lower === "localhost" || lower.endsWith(".localhost")) {
    return true;
  }
  if (net.isIP(lower)) {
    return isBlockedIp(lower);
  }
  return false;
}

function validateImageUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new DropImageError("Provide an image file or an image URL.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DropImageError("Image URL must be a valid http(s) URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new DropImageError("Image URL must start with http:// or https://.");
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new DropImageError("Image URL host is not allowed.");
  }
  return parsed.toString();
}

async function assertResolvedHostAllowed(urlString, dnsLookup) {
  const parsed = new URL(urlString);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new DropImageError("Image URL host is not allowed.");
    }
    return;
  }
  let records;
  try {
    records = await dnsLookup(host, { all: true });
  } catch (error) {
    throw new DropImageError("Could not resolve the image URL host. Check the link and try again.", {
      cause: error,
    });
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new DropImageError("Could not resolve the image URL host.");
  }
  for (const record of list) {
    const addr = typeof record === "string" ? record : record?.address;
    if (!addr || isBlockedIp(addr)) {
      throw new DropImageError("Image URL host is not allowed.");
    }
  }
}

async function readResponseWithLimit(response, maxBytes = MAX_IMAGE_BYTES) {
  const contentLengthHeader = response.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new DropImageError("Image must be 8 MB or smaller.");
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new DropImageError("Image must be 8 MB or smaller.");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new DropImageError("Image must be 8 MB or smaller.");
  }
  return Buffer.from(arrayBuffer);
}

async function downloadAndValidateImage(
  url,
  { fetchImpl = fetch, dnsLookup = null, maxBytes = MAX_IMAGE_BYTES } = {}
) {
  let currentUrl = validateImageUrl(url);
  const effectiveDns = dnsLookup ?? (fetchImpl === fetch ? dns.lookup : null);

  let response = null;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
    if (effectiveDns) {
      await assertResolvedHostAllowed(currentUrl, effectiveDns);
    }

    try {
      response = await fetchImpl(currentUrl, {
        redirect: "manual",
        signal:
          typeof AbortSignal?.timeout === "function"
            ? AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS)
            : undefined,
      });
    } catch (error) {
      throw new DropImageError("Could not download that image. Check the link and try again.", {
        cause: error,
      });
    }

    if (response?.status >= 300 && response?.status < 400) {
      const location = response.headers?.get?.("location");
      if (!location) {
        throw new DropImageError("Image URL redirect had no destination.");
      }
      if (hop === MAX_IMAGE_REDIRECTS) {
        throw new DropImageError("Image URL had too many redirects.");
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new DropImageError("Image URL redirect destination is invalid.");
      }
      currentUrl = validateImageUrl(nextUrl);
      continue;
    }

    break;
  }

  if (!response?.ok) {
    throw new DropImageError(
      `Could not download that image (HTTP ${response?.status ?? "error"}). Try another image.`
    );
  }

  const buffer = await readResponseWithLimit(response, maxBytes);
  const ext = detectImageExtension(buffer);
  if (!ext) {
    throw new DropImageError("Image must be a PNG, JPG, GIF, or WebP file.");
  }

  return { buffer, ext };
}

function ensureDropImagesDir(dataDir) {
  if (!dataDir) {
    throw new DropImageError("Data directory is not available for storing images.");
  }
  const dir = path.join(path.resolve(dataDir), DROP_IMAGES_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveStoredImagePath(dataDir, storedPath) {
  if (!storedPath || typeof storedPath !== "string") return null;
  if (path.isAbsolute(storedPath)) {
    if (!dataDir) return storedPath;
    const imagesDir = path.resolve(dataDir, DROP_IMAGES_DIR_NAME);
    const resolved = path.resolve(storedPath);
    if (resolved.startsWith(`${imagesDir}${path.sep}`)) {
      return resolved;
    }
    return null;
  }
  if (!dataDir) return null;
  const imagesDir = path.resolve(dataDir, DROP_IMAGES_DIR_NAME);
  const resolved = path.resolve(dataDir, storedPath);
  if (!resolved.startsWith(`${imagesDir}${path.sep}`)) {
    return null;
  }
  return resolved;
}

function sanitizeIdForFilename(id) {
  return String(id || "image")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64) || "image";
}

function saveImageBuffer(dataDir, prefix, buffer, ext) {
  if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
    throw new DropImageError("Image must be a PNG, JPG, GIF, or WebP file.");
  }
  if (!buffer || buffer.length === 0) {
    throw new DropImageError("Image file is empty.");
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new DropImageError("Image must be 8 MB or smaller.");
  }

  const imagesDir = ensureDropImagesDir(dataDir);
  const filename = `${sanitizeIdForFilename(prefix)}.${ext}`;
  const fullPath = path.join(imagesDir, filename);
  const tmpPath = path.join(imagesDir, `.${filename}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, fullPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure for temp file.
    }
    throw new DropImageError("Could not save the image file.", { cause: error });
  }

  return {
    imagePath: `${DROP_IMAGES_DIR_NAME}/${filename}`,
    imageName: filename,
    fullPath,
  };
}

async function saveDraftImageFromSource(
  dataDir,
  draftId,
  { attachment = null, url = null, fetchImpl = fetch } = {}
) {
  let sourceUrl = null;
  if (attachment) {
    if (typeof attachment.size === "number" && attachment.size > MAX_IMAGE_BYTES) {
      throw new DropImageError("Image must be 8 MB or smaller.");
    }
    sourceUrl = attachment.url || attachment.proxyURL || null;
  } else if (url) {
    sourceUrl = url;
  }

  if (!sourceUrl) {
    throw new DropImageError("Upload a picture or enter an image URL.");
  }

  const { buffer, ext } = await downloadAndValidateImage(sourceUrl, { fetchImpl });
  const suffix = randomBytes(3).toString("hex");
  return saveImageBuffer(dataDir, `draft-${sanitizeIdForFilename(draftId)}-${suffix}`, buffer, ext);
}

async function saveDropImageFromSource(
  dataDir,
  dropId,
  { attachment = null, url = null, fetchImpl = fetch } = {}
) {
  let sourceUrl = null;
  if (attachment) {
    if (typeof attachment.size === "number" && attachment.size > MAX_IMAGE_BYTES) {
      throw new DropImageError("Image must be 8 MB or smaller.");
    }
    sourceUrl = attachment.url || attachment.proxyURL || null;
  } else if (url) {
    sourceUrl = url;
  }

  if (!sourceUrl) {
    throw new DropImageError("Upload a picture or enter an image URL.");
  }

  const { buffer, ext } = await downloadAndValidateImage(sourceUrl, { fetchImpl });
  const suffix = randomBytes(3).toString("hex");
  return saveImageBuffer(dataDir, `${sanitizeIdForFilename(dropId)}-${suffix}`, buffer, ext);
}

function finalizeDraftImageForDrop(dataDir, draftImagePath, dropId) {
  const sourcePath = resolveStoredImagePath(dataDir, draftImagePath);
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new DropImageError("The saved draft picture could not be found. Please upload it again.");
  }

  const buffer = fs.readFileSync(sourcePath);
  const ext = detectImageExtension(buffer);
  if (!ext) {
    throw new DropImageError("The saved draft picture is not a valid PNG, JPG, GIF, or WebP file.");
  }

  const saved = saveImageBuffer(dataDir, sanitizeIdForFilename(dropId), buffer, ext);
  return saved;
}

function deleteStoredImage(dataDir, storedPath) {
  const resolved = resolveStoredImagePath(dataDir, storedPath);
  if (!resolved) return false;
  try {
    fs.unlinkSync(resolved);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
}

function buildDropImageAttachment(dataDir, { imagePath, imageName } = {}) {
  const resolved = resolveStoredImagePath(dataDir, imagePath);
  if (!resolved || !fs.existsSync(resolved)) {
    return null;
  }
  const name = imageName || path.basename(resolved);
  return new AttachmentBuilder(resolved, { name });
}

export {
  ALLOWED_IMAGE_EXTENSIONS,
  DISCORD_UPLOAD_FILE_TYPES,
  DROP_IMAGES_DIR_NAME,
  MAX_IMAGE_BYTES,
  DropImageError,
  detectImageExtension,
  isBlockedIp,
  isBlockedHostname,
  validateImageUrl,
  downloadAndValidateImage,
  ensureDropImagesDir,
  resolveStoredImagePath,
  saveImageBuffer,
  saveDraftImageFromSource,
  saveDropImageFromSource,
  finalizeDraftImageForDrop,
  deleteStoredImage,
  buildDropImageAttachment,
};
