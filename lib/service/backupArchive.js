/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The file format of a Hawkeye backup: a folder packed as gzip'd tar and
 * encrypted with AES-256-GCM under a key derived from the backup password.
 *
 * Layout:
 *
 *   'HKBK' | u8 format | u8 logN | u8 r | u8 p | 16 B salt | 12 B nonce
 *   | u32be summary length | summary JSON
 *   | AES-256-GCM(gzip(tar)) with every byte above as additional data
 *   | 16 B GCM tag
 *
 * The summary (when, how, which deployments, settings or not) is plaintext,
 * so the backup list needs no password; app names are not secret. It is
 * authenticated together with the payload, so a changed summary is refused
 * on unpack like a changed payload.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { create, extract } from 'tar';

const MAGIC = Buffer.from('HKBK', 'ascii');
const FORMAT = 1;
const SCRYPT_LOG_N = 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** Magic, format, scrypt parameters, salt, nonce and the summary length. */
const FIXED_HEADER_BYTES = MAGIC.length + 4 + SALT_BYTES + NONCE_BYTES + 4;
const MAX_SUMMARY_BYTES = 1024 * 1024;

/**
 * @typedef {{
 *   format: 1,
 *   createdAt: number,
 *   trigger: 'manual' | 'auto' | 'mcp',
 *   hawkeyeVersion: string,
 *   deployments: string[],
 *   settings: boolean,
 * }} BackupSummary
 */

/** The password does not fit, or the file was changed after it was written. */
export class BackupPasswordError extends Error {
  constructor() {
    super('The password does not fit this backup, or the file was changed.');
    this.name = 'BackupPasswordError';
  }
}

/** The file is not a Hawkeye backup, or one this version cannot read. */
export class BackupFormatError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

/**
 * Derive the AES key from the password.
 *
 * @param {string} password
 * @param {Buffer} salt
 * @param {{ logN: number, r: number, p: number }} params
 * @returns {Promise<Buffer>}
 */
function deriveKey(password, salt, { logN, r, p }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, { N: 2 ** logN, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/**
 * Read and check the plaintext header of a backup file.
 *
 * @param {string} file
 * @returns {Promise<{ header: Buffer, summary: BackupSummary, params: { logN: number, r: number, p: number },
 *   salt: Buffer, nonce: Buffer, payloadStart: number, size: number }>}
 * @throws {BackupFormatError}
 */
async function readHeader(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const fixed = Buffer.alloc(FIXED_HEADER_BYTES);
    const { bytesRead } = await handle.read(fixed, 0, FIXED_HEADER_BYTES, 0);
    if (bytesRead < FIXED_HEADER_BYTES || !fixed.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new BackupFormatError('This is not a Hawkeye backup.');
    }
    const format = fixed[4];
    if (format > FORMAT) {
      throw new BackupFormatError(`This backup was made by a newer Hawkeye (format ${format}). Update Hawkeye first.`);
    }
    if (format !== FORMAT) throw new BackupFormatError('This is not a Hawkeye backup.');
    const params = { logN: fixed[5], r: fixed[6], p: fixed[7] };
    let at = 8;
    const salt = fixed.subarray(at, at + SALT_BYTES);
    at += SALT_BYTES;
    const nonce = fixed.subarray(at, at + NONCE_BYTES);
    at += NONCE_BYTES;
    const summaryLength = fixed.readUInt32BE(at);
    const payloadStart = FIXED_HEADER_BYTES + summaryLength;
    if (summaryLength > MAX_SUMMARY_BYTES || payloadStart + TAG_BYTES > size) {
      throw new BackupFormatError('This Hawkeye backup is incomplete.');
    }
    const summaryBytes = Buffer.alloc(summaryLength);
    await handle.read(summaryBytes, 0, summaryLength, FIXED_HEADER_BYTES);
    let summary;
    try {
      summary = JSON.parse(summaryBytes.toString('utf8'));
    } catch {
      throw new BackupFormatError('This Hawkeye backup is damaged.');
    }
    return { header: Buffer.concat([fixed, summaryBytes]), summary, params, salt, nonce, payloadStart, size };
  } finally {
    await handle.close();
  }
}

/**
 * Pack `sourceDir` into an encrypted backup at `targetFile`. The file is
 * written under a temp name next to it and renamed once complete, mode 600.
 *
 * @param {string} sourceDir - Folder whose content goes into the archive.
 * @param {string} targetFile - Path of the backup file.
 * @param {string} password - Backup password.
 * @param {BackupSummary} summary - Plaintext summary stored in the header.
 * @returns {Promise<{ size: number }>}
 */
export async function packBackup(sourceDir, targetFile, password, summary) {
  const params = { logN: SCRYPT_LOG_N, r: SCRYPT_R, p: SCRYPT_P };
  const salt = crypto.randomBytes(SALT_BYTES);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const summaryBytes = Buffer.from(JSON.stringify(summary), 'utf8');
  const fixed = Buffer.alloc(FIXED_HEADER_BYTES);
  MAGIC.copy(fixed, 0);
  fixed[4] = FORMAT;
  fixed[5] = params.logN;
  fixed[6] = params.r;
  fixed[7] = params.p;
  salt.copy(fixed, 8);
  nonce.copy(fixed, 8 + SALT_BYTES);
  fixed.writeUInt32BE(summaryBytes.length, 8 + SALT_BYTES + NONCE_BYTES);
  const header = Buffer.concat([fixed, summaryBytes]);

  const key = await deriveKey(password, salt, params);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(header);

  const tmp = `${targetFile}.tmp`;
  if (!(await fsp.stat(sourceDir)).isDirectory()) throw new Error(`${sourceDir} is not a folder.`);
  try {
    // strict: a file that vanishes or changes while it is read fails the
    // backup instead of leaving a short entry in it.
    const archive = create({ gzip: true, cwd: path.resolve(sourceDir), portable: true, strict: true }, ['.']);
    await pipeline(
      Readable.fromWeb(archive),
      cipher,
      async function* frame(source) {
        yield header;
        for await (const chunk of source) yield chunk;
        yield cipher.getAuthTag();
      },
      fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
    );
    // Created with mode 600 already; some mounts refuse chmod altogether.
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, targetFile);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  const { size } = await fsp.stat(targetFile);
  return { size };
}

/**
 * The plaintext summary of a backup file. Not authenticated here: a changed
 * summary is only noticed by {@link unpackBackup}.
 *
 * @param {string} file
 * @returns {Promise<BackupSummary>}
 * @throws {BackupFormatError}
 */
export async function readBackupSummary(file) {
  return (await readHeader(file)).summary;
}

/**
 * Decrypt and unpack a backup into `targetDir`, which must exist. The whole
 * file is decrypted and its tag checked before anything is unpacked, so a
 * wrong password or a changed file leaves `targetDir` untouched. Only
 * regular files and folders are unpacked: links and devices are skipped.
 *
 * @param {string} file
 * @param {string} password
 * @param {string} targetDir
 * @returns {Promise<BackupSummary>}
 * @throws {BackupFormatError | BackupPasswordError}
 */
export async function unpackBackup(file, password, targetDir) {
  const { header, summary, params, salt, nonce, payloadStart, size } = await readHeader(file);
  const key = await deriveKey(password, salt, params);
  const tag = Buffer.alloc(TAG_BYTES);
  const handle = await fsp.open(file, 'r');
  try {
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);

  const target = path.resolve(targetDir);
  const tmpTar = `${target}.tar.gz.tmp`;
  try {
    try {
      const payloadEnd = size - TAG_BYTES - 1;
      const payload =
        payloadEnd >= payloadStart
          ? fs.createReadStream(file, { start: payloadStart, end: payloadEnd })
          : Readable.from([]);
      await pipeline(payload, decipher, fs.createWriteStream(tmpTar, { mode: 0o600 }));
    } catch (err) {
      // A full disk or a folder Hawkeye cannot write to is no wrong password.
      if (err?.syscall) throw err;
      throw new BackupPasswordError();
    }
    await extract({
      file: tmpTar,
      cwd: target,
      strict: true,
      filter: (entryPath, entry) => entry.type === 'File' || entry.type === 'Directory',
    });
  } finally {
    await fsp.rm(tmpTar, { force: true });
  }
  return summary;
}
