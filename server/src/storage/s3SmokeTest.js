import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { buildStorageKey, createS3ObjectStorage } from './objectStorageAdapter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');

dotenv.config({ path: path.join(SERVER_ROOT, '.env') });

function isPlaceholder(val) {
  return !val || /^<.*>$/.test(String(val).trim());
}

async function runLiveS3SmokeTest() {
  const endpoint = process.env.STORAGE_S3_ENDPOINT?.trim();
  const bucket = process.env.STORAGE_S3_BUCKET?.trim();
  const region = process.env.STORAGE_S3_REGION?.trim();
  const accessKey = process.env.STORAGE_S3_ACCESS_KEY?.trim();
  const secretKey = process.env.STORAGE_S3_SECRET_KEY?.trim();

  const missing = [];
  if (isPlaceholder(endpoint)) missing.push('STORAGE_S3_ENDPOINT');
  if (isPlaceholder(bucket)) missing.push('STORAGE_S3_BUCKET');
  if (isPlaceholder(region)) missing.push('STORAGE_S3_REGION');
  if (isPlaceholder(accessKey)) missing.push('STORAGE_S3_ACCESS_KEY');
  if (isPlaceholder(secretKey)) missing.push('STORAGE_S3_SECRET_KEY');

  if (missing.length > 0) {
    console.error(
      JSON.stringify({
        event: 's3_live_smoke_not_run',
        status: 'NOT_RUN',
        reason: `Missing required S3 configuration: ${missing.join(', ')}`,
      })
    );
    process.exitCode = 2;
    return;
  }

  const adapter = createS3ObjectStorage({
    endpoint,
    bucket,
    region,
    accessKey,
    secretKey,
  });

  const testKey = buildStorageKey(crypto.randomUUID(), crypto.randomUUID());
  const sampleBuffer = Buffer.from(
    `FieldSync opt-in live S3 storage smoke probe (${new Date().toISOString()})\n`,
    'utf8'
  );
  const expectedChecksum = crypto.createHash('sha256').update(sampleBuffer).digest('hex');
  const startedAt = Date.now();
  let uploaded = false;

  try {
    const putResult = await adapter.putObject(testKey, sampleBuffer, { mimeType: 'text/plain' });
    uploaded = true;

    if (putResult.checksumSha256 !== expectedChecksum || putResult.sizeBytes !== sampleBuffer.length) {
      throw new Error('putObject return metadata mismatch.');
    }

    const headResult = await adapter.headObject(testKey);
    if (!headResult.exists) {
      throw new Error('headObject reported exists=false immediately after putObject.');
    }
    if (headResult.sizeBytes !== sampleBuffer.length) {
      throw new Error(`headObject size mismatch: expected ${sampleBuffer.length}, got ${headResult.sizeBytes}`);
    }
    if (headResult.checksumSha256 && headResult.checksumSha256 !== expectedChecksum) {
      throw new Error('headObject sha256 metadata mismatch.');
    }

    const downloaded = await adapter.getObjectBuffer(testKey);
    if (Buffer.compare(downloaded, sampleBuffer) !== 0) {
      throw new Error('getObjectBuffer content did not match uploaded buffer byte-for-byte.');
    }

    const keysBeforeDelete = await adapter.listKeys();
    if (!keysBeforeDelete.includes(testKey)) {
      throw new Error('listKeys() did not include the uploaded testKey.');
    }

    await adapter.deleteObject(testKey);

    const headAfterDelete = await adapter.headObject(testKey);
    if (headAfterDelete.exists) {
      throw new Error('Object still existed in headObject after deleteObject.');
    }

    const keysAfterDelete = await adapter.listKeys();
    if (keysAfterDelete.includes(testKey)) {
      throw new Error('listKeys() still returned testKey after deleteObject.');
    }

    console.log(
      JSON.stringify({
        event: 's3_live_smoke_passed',
        status: 'PASSED',
        provider: 's3',
        bucket,
        region,
        endpointOrigin: new URL(endpoint).origin,
        testKey,
        sizeBytes: sampleBuffer.length,
        headMetadataSha256Present: Boolean(headResult.checksumSha256),
        durationMs: Date.now() - startedAt,
      })
    );
  } finally {
    if (uploaded) {
      await adapter.deleteObject(testKey).catch((cleanupErr) => {
        console.error(
          JSON.stringify({
            event: 's3_live_smoke_cleanup_failed',
            testKey,
            message: cleanupErr?.message || 'Cleanup delete failed',
          })
        );
      });
    }
  }
}

runLiveS3SmokeTest().catch((err) => {
  console.error(
    JSON.stringify({
      event: 's3_live_smoke_failed',
      status: 'FAILED',
      message: err?.message || 'Unknown error',
      errorName: err?.name || null,
      httpStatusCode: err?.$metadata?.httpStatusCode || null,
    })
  );
  process.exitCode = 1;
});
