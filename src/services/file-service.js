'use strict';

// File library transfers: uploads land in quarantine, an operator publishes
// them into content-addressed storage, and downloads use one-use tokens.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readZip, createZip } = require('../packets/archive');
const { decodeCp437 } = require('./ansi-gallery');
const { canWrite, canBrowse, canAccessFileArea } = require('../core/caller-access');

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const TRANSFER_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_TRANSFERS = 3;
const QUARANTINE_QUOTA_BYTES = 16 * 1024 * 1024;
const UPLOAD_RATE_WINDOW_MINUTES = 15;
const MAX_UPLOADS_PER_WINDOW = 10;
const BATCH_MAX_FILES = 25;
const BATCH_MAX_BYTES = 8 * 1024 * 1024;
const BATCH_RATE_WINDOW_MINUTES = 15;
const MAX_BATCHES_PER_WINDOW = 10;

function clientError(message) {
  const error = new Error(message);
  error.expose = true;
  return error;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function writeBlob(target, content) {
  const temp = `${target}.tmp-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Quarantine storage is content-addressed, so uploading identical bytes again
// can reuse the existing blob instead of failing with EEXIST.
function storeQuarantineBlob(target, content) {
  if (fs.existsSync(target)) {
    try {
      if (fs.readFileSync(target).equals(content)) return true;
    } catch { /* fall through and replace */ }
    writeBlob(target, content);
    return false;
  }
  try {
    fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
    return false;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (fs.readFileSync(target).equals(content)) return true;
    writeBlob(target, content);
    return false;
  }
}

function expiry() {
  return new Date(Date.now() + TRANSFER_TTL_MS).toISOString().slice(0, 19).replace('T', ' ');
}

// FILE_ID.DIZ: an ASP description sidecar at the root of an uploaded archive.
// It is uploader-supplied advertising, so it is normalised, stripped of ANSI,
// capped at the documented 10 lines of 45 characters, and only used as a
// default description.
const DIZ_LINES = 10;
const DIZ_WIDTH = 45;

function extractDiz(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';
  if (buffer.readUInt32LE(0) !== 0x04034b50) return '';
  let archive;
  try {
    archive = readZip(buffer, { entries: 64, entryBytes: 256 * 1024, totalBytes: 1024 * 1024 });
  } catch {
    return '';
  }
  let entry = null;
  for (const [name, body] of archive) {
    if (/^file_id\.diz$/i.test(name)) { entry = body; break; }
  }
  if (!entry) return '';
  const text = decodeCp437(entry)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/\r\n?/g, '\n');
  return text.split('\n')
    .map((line) => line.trim().slice(0, DIZ_WIDTH))
    .filter((line, index, all) => line || all.slice(index).some(Boolean))
    .slice(0, DIZ_LINES)
    .join('\n');
}

class FileService {
  constructor({ database, config, root }) {
    this.db = database;
    this.config = config;
    this.root = path.resolve(root);
    this.quarantineDir = path.join(this.root, '.quarantine');
    this.libraryDir = path.join(this.root, '.library');
    fs.mkdirSync(this.quarantineDir, { recursive: true });
    fs.mkdirSync(this.libraryDir, { recursive: true });
  }

  hasAreaAccess(user, areaId) {
    const area = this.config.fileAreas.find(area => area.id === areaId);
    return canAccessFileArea(user, area, this.config);
  }

  createUpload(user, { areaId, filename }) {
    const current = this.db.users.getById(user.id);
    if (!canWrite(current) || !this.hasAreaAccess(current, areaId)) {
      throw clientError('Uploads require an active account with access to this area.');
    }
    const purpose = `file-upload:${Number(areaId)}`;
    if (this.db.transfers.countRecent(user.id, 'file-upload:', UPLOAD_RATE_WINDOW_MINUTES) >= MAX_UPLOADS_PER_WINDOW) {
      throw clientError(`Upload creation limit reached (${MAX_UPLOADS_PER_WINDOW} per ${UPLOAD_RATE_WINDOW_MINUTES} minutes). Try again later.`);
    }
    const pendingBytes = this.db.fileLibrary.quarantinedBytesByUploader(user.id);
    if (pendingBytes >= QUARANTINE_QUOTA_BYTES) {
      throw clientError(`Quarantine quota exceeded (${QUARANTINE_QUOTA_BYTES / (1024 * 1024)} MiB pending). Wait for the SysOp to review your uploads.`);
    }
    if (this.db.transfers.countActive(user.id, purpose) >= MAX_ACTIVE_TRANSFERS) {
      throw clientError('Too many active uploads. Use or let an earlier link expire.');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const safeName = String(filename || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'upload.bin';
    this.db.transfers.create(user.id, purpose, hashToken(token), safeName,
      'application/octet-stream', MAX_UPLOAD_BYTES, expiry());
    return { token, filename: safeName, maxBytes: MAX_UPLOAD_BYTES, areaId: Number(areaId) };
  }

  hasPendingUpload(token, areaId) {
    return Boolean(this.db.transfers.get(hashToken(token), `file-upload:${Number(areaId)}`));
  }

  consumeUpload(token, areaId, content) {
    if (!Buffer.isBuffer(content) || content.length === 0) throw clientError('Empty upload.');
    if (content.length > MAX_UPLOAD_BYTES) throw clientError('Upload too large.');
    const purpose = `file-upload:${Number(areaId)}`;
    const tokenHash = hashToken(token);
    const row = this.db.transfers.get(tokenHash, purpose);
    if (!row) return null;
    const current = this.db.users.getById(row.user_id);
    if (!canWrite(current) || !this.hasAreaAccess(current, areaId)) return null;

    const pendingBytes = this.db.fileLibrary.quarantinedBytesByUploader(row.user_id);
    if (pendingBytes + content.length > QUARANTINE_QUOTA_BYTES) {
      throw clientError(`Quarantine quota exceeded (${QUARANTINE_QUOTA_BYTES / (1024 * 1024)} MiB pending). Wait for the SysOp to review your uploads.`);
    }

    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const target = path.join(this.quarantineDir, sha256);
    storeQuarantineBlob(target, content);
    const file = this.db.fileLibrary.createQuarantined({
      areaId: Number(areaId),
      filename: row.filename,
      description: extractDiz(content),
      size: content.length,
      uploadedBy: row.user_id,
      sha256,
      storageKey: path.relative(this.root, target),
    });
    this.db.transfers.consume(tokenHash, purpose);
    return { file };
  }

  approve(fileId) {
    const file = this.db.fileLibrary.get(fileId);
    if (!file || file.state !== 'quarantined') return null;
    const source = path.join(this.quarantineDir, file.sha256);
    const dir = path.join(this.libraryDir, file.sha256.slice(0, 2));
    const target = path.join(dir, file.sha256);
    if (fs.existsSync(target)) {
      // Another row with identical bytes was already published.
      fs.rmSync(source, { force: true });
    } else {
      if (!fs.existsSync(source)) return null;
      fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(source, target);
    }
    this.db.fileLibrary.publish(fileId, { storageKey: path.relative(this.root, target), sha256: file.sha256 });
    return this.db.fileLibrary.get(fileId);
  }

  reject(fileId) {
    const file = this.db.fileLibrary.get(fileId);
    if (!file || file.state !== 'quarantined') return null;
    if (!this.db.fileLibrary.hasOtherQuarantinedSha(file.sha256, fileId)) {
      fs.rmSync(path.join(this.quarantineDir, file.sha256), { force: true });
    }
    this.db.fileLibrary.reject(fileId);
    return this.db.fileLibrary.get(fileId);
  }

  createDownload(user, fileId, selectedAreaId) {
    const file = this.db.fileLibrary.get(fileId);
    const current = this.db.users.getById(user.id);
    if (!file || file.state !== 'published' || file.area_id !== selectedAreaId ||
        !this.hasAreaAccess(current, file.area_id)) return null;
    const purpose = `file-download:${Number(fileId)}`;
    const token = crypto.randomBytes(32).toString('base64url');
    this.db.transfers.create(user.id, purpose, hashToken(token), file.filename,
      file.mime || 'application/octet-stream', file.size, expiry());
    return { token, filename: file.filename, fileId: Number(fileId) };
  }

  consumeDownload(token, fileId) {
    const purpose = `file-download:${Number(fileId)}`;
    const tokenHash = hashToken(token);
    const row = this.db.transfers.get(tokenHash, purpose);
    if (!row) return null;
    const file = this.db.fileLibrary.get(fileId);
    if (!file || file.state !== 'published' ||
        !this.hasAreaAccess(this.db.users.getById(row.user_id), file.area_id)) return null;
    const full = path.join(this.root, file.storage_key);
    if (!fs.existsSync(full)) return null;
    if (!this.db.transfers.consume(tokenHash, purpose)) return null;
    this.db.fileLibrary.incrementDownload(fileId);
    return { path: full, filename: file.filename, mime: file.mime || 'application/octet-stream', size: file.size };
  }

  // One ZIP from the caller's tagged files, bounded like every other transfer
  // and limited to files the caller may still access.
  createBatch(user) {
    const current = this.db.users.getById(user.id);
    if (this.db.transfers.countRecent(user.id, 'file-batch', BATCH_RATE_WINDOW_MINUTES) >= MAX_BATCHES_PER_WINDOW) {
      throw clientError(`Batch download limit reached (${MAX_BATCHES_PER_WINDOW} per ${BATCH_RATE_WINDOW_MINUTES} minutes). Try again later.`);
    }
    const tagged = this.db.fileTags.list(user.id)
      .map((item) => this.db.fileLibrary.get(item.file_id))
      .filter((file) => file && file.state === 'published' && this.hasAreaAccess(current, file.area_id));
    if (tagged.length === 0) throw clientError('No published files are tagged.');
    const entries = [];
    for (const file of tagged.slice(0, BATCH_MAX_FILES)) {
      const full = path.join(this.root, file.storage_key);
      if (!fs.existsSync(full)) continue;
      entries.push({ name: file.filename, data: fs.readFileSync(full) });
    }
    if (entries.length === 0) throw clientError('Tagged files are no longer available.');
    const zip = createZip(entries, {
      entries: BATCH_MAX_FILES, entryBytes: MAX_UPLOAD_BYTES, totalBytes: BATCH_MAX_BYTES,
    });
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const staging = path.join(this.quarantineDir, `.batch-${crypto.randomUUID()}.zip`);
    fs.writeFileSync(staging, zip, { flag: 'wx', mode: 0o600 });
    const transfer = this.db.transfers.create(user.id, 'file-batch', tokenHash,
      'NODEHOUSE-BATCH.zip', 'application/zip', zip.length, expiry());
    fs.renameSync(staging, path.join(this.quarantineDir, `batch-${transfer.id}.zip`));
    return { token, filename: 'NODEHOUSE-BATCH.zip', count: entries.length, size: zip.length };
  }

  consumeBatchDownload(token) {
    const tokenHash = hashToken(token);
    const row = this.db.transfers.get(tokenHash, 'file-batch');
    if (!row) return null;
    // Access is rechecked at download time, like the single-file path.
    const user = this.db.users.getById(row.user_id);
    if (!user || !canWrite(user) || !canBrowse(user, this.config)) return null;
    const file = path.join(this.quarantineDir, `batch-${row.id}.zip`);
    if (!fs.existsSync(file)) return null;
    if (!this.db.transfers.consume(tokenHash, 'file-batch')) return null;
    return {
      path: file,
      filename: row.filename,
      mime: 'application/zip',
      complete: () => fs.rmSync(file, { force: true }),
    };
  }

  // Remove expired batch archives and stale batch staging files.
  cleanup() {
    const cutoff = Date.now() - (48 * 60 * 60 * 1000);
    let removed = 0;
    for (const name of fs.readdirSync(this.quarantineDir)) {
      const full = path.join(this.quarantineDir, name);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff && (name.startsWith('batch-') || name.startsWith('.batch-'))) {
          fs.rmSync(full, { force: true });
          removed += 1;
        }
      } catch { /* raced with another cleanup */ }
    }
    return removed;
  }
}

module.exports = { FileService, MAX_UPLOAD_BYTES, hashToken, extractDiz };
