import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { ForbiddenError, ValidationError } from '../utils/errors.js';

const STORAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertValidStorageKey(storageKey) {
  if (typeof storageKey !== 'string' || !STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new ValidationError('Invalid attachment storage key format.', [
      { field: 'storageKey', issue: 'Must match <jobUuid>/<attachmentUuid>' },
    ]);
  }
  return storageKey.toLowerCase();
}

export function buildStorageKey(jobId, attachmentId) {
  return assertValidStorageKey(`${jobId}/${attachmentId}`);
}

export function createLocalDiskObjectStorage({ baseDir }) {
  const resolvedRoot = path.resolve(baseDir);

  function resolveSafePath(storageKey) {
    const safeKey = assertValidStorageKey(storageKey);
    const fullPath = path.resolve(resolvedRoot, safeKey);
    if (!fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new ForbiddenError('Path traversal outside private storage root is forbidden.', 'INVALID_STORAGE_PATH');
    }
    return fullPath;
  }

  return {
    provider: 'local',

    async putObject(storageKey, buffer) {
      const targetPath = resolveSafePath(storageKey);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
      await fs.writeFile(tmpPath, buffer);
      await fs.rename(tmpPath, targetPath);

      const checksumSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      return {
        storageKey: assertValidStorageKey(storageKey),
        sizeBytes: buffer.length,
        checksumSha256,
      };
    },

    async headObject(storageKey) {
      const targetPath = resolveSafePath(storageKey);
      let stat;
      try {
        stat = await fs.stat(targetPath);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return { exists: false, sizeBytes: null, checksumSha256: null };
        }
        throw err;
      }

      if (!stat.isFile()) {
        return { exists: false, sizeBytes: null, checksumSha256: null };
      }

      const checksumSha256 = await new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = createReadStream(targetPath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
      });

      return {
        exists: true,
        sizeBytes: Number(stat.size),
        checksumSha256,
      };
    },

    async getObjectBuffer(storageKey) {
      const targetPath = resolveSafePath(storageKey);
      return fs.readFile(targetPath);
    },

    async deleteObject(storageKey) {
      const targetPath = resolveSafePath(storageKey);
      try {
        await fs.unlink(targetPath);
        return true;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return false;
        }
        throw err;
      }
    },

    async listKeys() {
      const keys = [];
      let jobDirs;
      try {
        jobDirs = await fs.readdir(resolvedRoot, { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT') return keys;
        throw err;
      }

      for (const dirEntry of jobDirs) {
        if (!dirEntry.isDirectory()) continue;
        const jobDirPath = path.join(resolvedRoot, dirEntry.name);
        const files = await fs.readdir(jobDirPath, { withFileTypes: true });
        for (const fileEntry of files) {
          if (!fileEntry.isFile()) continue;
          if (fileEntry.name.includes('.tmp-')) continue;
          const candidateKey = `${dirEntry.name}/${fileEntry.name}`;
          if (STORAGE_KEY_PATTERN.test(candidateKey)) {
            keys.push(candidateKey.toLowerCase());
          }
        }
      }

      return keys;
    },
  };
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function signS3Request({ method, url, region, accessKey, secretKey, payloadHash }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';
  const parsed = new URL(url);

  const canonicalHeaders = `host:${parsed.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    method,
    parsed.pathname,
    parsed.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function createS3ObjectStorage({ endpoint, bucket, region = 'us-east-1', accessKey, secretKey, fetchImpl = fetch }) {
  if (!endpoint || !bucket || !accessKey || !secretKey) {
    throw new Error(
      'S3 storage provider requires STORAGE_S3_ENDPOINT, STORAGE_S3_BUCKET, STORAGE_S3_ACCESS_KEY, and STORAGE_S3_SECRET_KEY.'
    );
  }

  const baseEndpoint = endpoint.replace(/\/+$/, '');

  function objectUrl(storageKey) {
    const safeKey = assertValidStorageKey(storageKey);
    return `${baseEndpoint}/${encodeURIComponent(bucket)}/${safeKey}`;
  }

  return {
    provider: 's3',

    async putObject(storageKey, buffer, { mimeType = 'application/octet-stream' } = {}) {
      const payloadHash = crypto.createHash('sha256').update(buffer).digest('hex');
      const url = objectUrl(storageKey);
      const authHeaders = signS3Request({
        method: 'PUT',
        url,
        region,
        accessKey,
        secretKey,
        payloadHash,
      });

      const res = await fetchImpl(url, {
        method: 'PUT',
        headers: {
          ...authHeaders,
          'Content-Type': mimeType,
          'x-amz-meta-sha256': payloadHash,
        },
        body: buffer,
      });

      if (!res.ok) {
        throw new Error(`S3 putObject failed with HTTP ${res.status}`);
      }

      return {
        storageKey: assertValidStorageKey(storageKey),
        sizeBytes: buffer.length,
        checksumSha256: payloadHash,
      };
    },

    async headObject(storageKey) {
      const url = objectUrl(storageKey);
      const emptyHash = crypto.createHash('sha256').update('').digest('hex');
      const authHeaders = signS3Request({
        method: 'HEAD',
        url,
        region,
        accessKey,
        secretKey,
        payloadHash: emptyHash,
      });

      const res = await fetchImpl(url, { method: 'HEAD', headers: authHeaders });
      if (res.status === 404) {
        return { exists: false, sizeBytes: null, checksumSha256: null };
      }
      if (!res.ok) {
        throw new Error(`S3 headObject failed with HTTP ${res.status}`);
      }

      const len = Number(res.headers.get('content-length'));
      const checksumSha256 = res.headers.get('x-amz-meta-sha256') || null;
      return {
        exists: true,
        sizeBytes: Number.isFinite(len) ? len : null,
        checksumSha256,
      };
    },

    async getObjectBuffer(storageKey) {
      const url = objectUrl(storageKey);
      const emptyHash = crypto.createHash('sha256').update('').digest('hex');
      const authHeaders = signS3Request({
        method: 'GET',
        url,
        region,
        accessKey,
        secretKey,
        payloadHash: emptyHash,
      });

      const res = await fetchImpl(url, { method: 'GET', headers: authHeaders });
      if (!res.ok) {
        throw new Error(`S3 getObjectBuffer failed with HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    },

    async deleteObject(storageKey) {
      const url = objectUrl(storageKey);
      const emptyHash = crypto.createHash('sha256').update('').digest('hex');
      const authHeaders = signS3Request({
        method: 'DELETE',
        url,
        region,
        accessKey,
        secretKey,
        payloadHash: emptyHash,
      });

      const res = await fetchImpl(url, { method: 'DELETE', headers: authHeaders });
      return res.ok || res.status === 404;
    },

    async listKeys() {
      return [];
    },
  };
}

export function createObjectStorageAdapter(config) {
  if (config.storageProvider === 's3') {
    return createS3ObjectStorage(config.storageS3 || {});
  }
  return createLocalDiskObjectStorage({ baseDir: config.storageLocalDir });
}
