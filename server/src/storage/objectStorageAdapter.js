import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ForbiddenError, ValidationError } from '../utils/errors.js';

const STORAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_S3_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'minio']);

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

export function assertValidS3Endpoint(rawEndpoint, bucket = null) {
  if (!rawEndpoint || typeof rawEndpoint !== 'string') {
    throw new Error('STORAGE_S3_ENDPOINT is required when STORAGE_PROVIDER=s3.');
  }

  let parsed;
  try {
    parsed = new URL(rawEndpoint.trim());
  } catch {
    throw new Error('STORAGE_S3_ENDPOINT must be a valid URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('STORAGE_S3_ENDPOINT must not embed credentials.');
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  const isLocalHost = LOCAL_S3_HOSTS.has(normalizedHost);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHost)) {
    throw new Error(
      'STORAGE_S3_ENDPOINT must use HTTPS for remote storage (HTTP is permitted only for local development/MinIO).'
    );
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  if (bucket && trimmedPath.endsWith(`/${bucket}`)) {
    throw new Error(
      'STORAGE_S3_ENDPOINT must not include the bucket name at the end of the path; use STORAGE_S3_BUCKET separately.'
    );
  }

  return `${parsed.origin}${trimmedPath}`;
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

function isS3NotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = err.name || err.Code || err.code;
  return (
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    err.$metadata?.httpStatusCode === 404
  );
}

function extractSha256Metadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  for (const [k, v] of Object.entries(metadata)) {
    if (k.toLowerCase() === 'sha256' && typeof v === 'string') {
      const trimmed = v.trim().toLowerCase();
      return trimmed || null;
    }
  }
  return null;
}

async function readSdkBodyToBuffer(body, maxBytes = null) {
  if (!body) {
    throw new Error('S3 getObjectBuffer returned an empty response body.');
  }

  let buffer;
  if (Buffer.isBuffer(body)) {
    buffer = body;
  } else if (body instanceof Uint8Array) {
    buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  } else if (typeof body.transformToByteArray === 'function') {
    const bytes = await body.transformToByteArray();
    buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of body) {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += bufChunk.length;
      if (maxBytes && totalBytes > maxBytes) {
        throw new ValidationError(
          `Attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
          [{ field: 'fileSize', maxBytes, actualBytes: totalBytes }],
          'ATTACHMENT_TOO_LARGE'
        );
      }
      chunks.push(bufChunk);
    }
    buffer = Buffer.concat(chunks);
  } else {
    throw new Error('S3 getObjectBuffer received an unsupported response body stream.');
  }

  if (maxBytes && buffer.length > maxBytes) {
    throw new ValidationError(
      `Attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
      [{ field: 'fileSize', maxBytes, actualBytes: buffer.length }],
      'ATTACHMENT_TOO_LARGE'
    );
  }

  return buffer;
}

export function createS3ObjectStorage({
  endpoint,
  bucket,
  region,
  accessKey,
  secretKey,
  client = null,
  s3Client = null,
  maxBytes = null,
  requestTimeoutMs = 30000,
  connectionTimeoutMs = 5000,
  maxAttempts = 3,
} = {}) {
  const injectedClient = client || s3Client;
  if (!bucket || typeof bucket !== 'string') {
    throw new Error(
      'S3 storage provider requires STORAGE_S3_ENDPOINT, STORAGE_S3_BUCKET, STORAGE_S3_REGION, STORAGE_S3_ACCESS_KEY, and STORAGE_S3_SECRET_KEY.'
    );
  }

  let activeClient = injectedClient;
  if (!activeClient) {
    if (!endpoint || !region || !accessKey || !secretKey) {
      throw new Error(
        'S3 storage provider requires STORAGE_S3_ENDPOINT, STORAGE_S3_BUCKET, STORAGE_S3_REGION, STORAGE_S3_ACCESS_KEY, and STORAGE_S3_SECRET_KEY.'
      );
    }

    const cleanEndpoint = assertValidS3Endpoint(endpoint, bucket);
    activeClient = new S3Client({
      region,
      endpoint: cleanEndpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: accessKey,
        secretAccessKey: secretKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts,
      requestHandler: {
        requestTimeout: requestTimeoutMs,
        connectionTimeout: connectionTimeoutMs,
      },
    });
  } else if (endpoint) {
    assertValidS3Endpoint(endpoint, bucket);
  }

  return {
    provider: 's3',

    async putObject(storageKey, buffer, { mimeType = 'application/octet-stream' } = {}) {
      const safeKey = assertValidStorageKey(storageKey);
      const bodyBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const checksumSha256 = crypto.createHash('sha256').update(bodyBuffer).digest('hex');

      await activeClient.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: safeKey,
          Body: bodyBuffer,
          ContentType: mimeType,
          Metadata: {
            sha256: checksumSha256,
          },
        })
      );

      return {
        storageKey: safeKey,
        sizeBytes: bodyBuffer.length,
        checksumSha256,
      };
    },

    async headObject(storageKey) {
      const safeKey = assertValidStorageKey(storageKey);
      try {
        const res = await activeClient.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: safeKey,
          })
        );

        const rawLength = res?.ContentLength;
        const sizeBytes =
          rawLength !== undefined && rawLength !== null && Number.isFinite(Number(rawLength))
            ? Number(rawLength)
            : null;
        const checksumSha256 = extractSha256Metadata(res?.Metadata);

        return {
          exists: true,
          sizeBytes,
          checksumSha256,
        };
      } catch (err) {
        if (isS3NotFoundError(err)) {
          return { exists: false, sizeBytes: null, checksumSha256: null };
        }
        throw err;
      }
    },

    async getObjectBuffer(storageKey) {
      const safeKey = assertValidStorageKey(storageKey);
      const res = await activeClient.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: safeKey,
        })
      );

      if (
        maxBytes &&
        res?.ContentLength !== undefined &&
        res?.ContentLength !== null &&
        Number(res.ContentLength) > maxBytes
      ) {
        throw new ValidationError(
          `Attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
          [{ field: 'fileSize', maxBytes, actualBytes: Number(res.ContentLength) }],
          'ATTACHMENT_TOO_LARGE'
        );
      }

      return readSdkBodyToBuffer(res?.Body, maxBytes);
    },

    async deleteObject(storageKey) {
      const safeKey = assertValidStorageKey(storageKey);
      try {
        await activeClient.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: safeKey,
          })
        );
        return true;
      } catch (err) {
        if (isS3NotFoundError(err)) {
          return false;
        }
        throw err;
      }
    },

    async listKeys() {
      const keys = [];
      const seenTokens = new Set();
      let continuationToken;

      do {
        const res = await activeClient.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          })
        );

        const contents = Array.isArray(res?.Contents) ? res.Contents : [];
        for (const item of contents) {
          const candidate = item?.Key;
          if (typeof candidate === 'string' && STORAGE_KEY_PATTERN.test(candidate)) {
            keys.push(candidate.toLowerCase());
          }
        }

        if (res?.IsTruncated) {
          const nextToken = res.NextContinuationToken;
          if (!nextToken || typeof nextToken !== 'string') {
            throw new Error('S3 listKeys received truncated response without NextContinuationToken.');
          }
          if (seenTokens.has(nextToken) || nextToken === continuationToken) {
            throw new Error('S3 listKeys detected repeated pagination continuation token.');
          }
          seenTokens.add(nextToken);
          continuationToken = nextToken;
        } else {
          continuationToken = undefined;
        }
      } while (continuationToken);

      return keys;
    },
  };
}

export function createObjectStorageAdapter(config) {
  if (config.storageProvider === 's3') {
    return createS3ObjectStorage({
      ...(config.storageS3 || {}),
      maxBytes: config.attachmentMaxBytes || null,
    });
  }
  return createLocalDiskObjectStorage({ baseDir: config.storageLocalDir });
}
