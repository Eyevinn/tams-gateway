import {
  DeleteObjectsCommand,
  S3Client,
  type DeleteObjectsCommandOutput,
  type ObjectIdentifier
} from '@aws-sdk/client-s3';
import { stores, type Store } from './stores';

// Result of a bulk delete: which object_ids were removed and which the store
// reported as failed (so the caller can log/surface partial failures rather
// than silently dropping them).
export interface DeleteS3ObjectsResult {
  deleted: string[];
  errors: { object_id: string; message: string }[];
}

// object_id is stored as `<bucket>/<key>` (see postStorage.ts). Split on the
// first `/` so keys that themselves contain slashes stay intact.
const parseObjectId = (
  objectId: string
): { bucket: string; key: string } | undefined => {
  const slash = objectId.indexOf('/');
  if (slash <= 0 || slash === objectId.length - 1) {
    return undefined;
  }
  return {
    bucket: objectId.slice(0, slash),
    key: objectId.slice(slash + 1)
  };
};

// How long a store may take to accept a connection, and to start its answer.
// Each attempt has its own limits. The workers that delete do one thing at a
// time, so without a limit a store that goes silent would stop every later
// delete.
const CONNECTION_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 2;

// A failure can carry an empty message: a refused connection to a host with
// several addresses is an AggregateError with only a code.
const describeError = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err) || 'unknown error';
  const { code } = err as Error & { code?: string };
  return err.message || code || err.name || 'unknown error';
};

// Build one client per call. Mirrors createS3URL: same S3_ENDPOINT_URL, same
// env credentials, same region default. forcePathStyle keeps it working against
// S3-compatible endpoints (e.g. MinIO) where the bucket is in the path, which is
// how object_id (`<bucket>/<key>`) is already addressed elsewhere.
const buildClient = (
  { endpoint, region, credentials }: Store,
  requestTimeout: number
): S3Client =>
  new S3Client({
    endpoint,
    region,
    credentials,
    forcePathStyle: true,
    maxAttempts: MAX_ATTEMPTS,
    requestHandler: {
      connectionTimeout: CONNECTION_TIMEOUT_MS,
      requestTimeout,
      throwOnRequestTimeout: true
    }
  });

// Permanently delete the given media objects from the object store. Objects are
// grouped by bucket and removed with one DeleteObjects (bulk) request per
// bucket. Malformed object_ids (no `<bucket>/<key>` shape) are reported as
// errors rather than thrown, so a single bad value never aborts the rest.
const deleteFromStore = async (
  store: Store,
  objectIds: string[],
  requestTimeout: number
): Promise<DeleteS3ObjectsResult> => {
  const result: DeleteS3ObjectsResult = { deleted: [], errors: [] };
  if (objectIds.length === 0) {
    return result;
  }

  // Group keys per bucket; remember which object_id each (bucket,key) came from
  // so we can report back in the caller's object_id terms.
  const byBucket = new Map<string, Map<string, string>>();
  for (const objectId of objectIds) {
    const parsed = parseObjectId(objectId);
    if (!parsed) {
      result.errors.push({
        object_id: objectId,
        message: 'malformed object_id, expected "<bucket>/<key>"'
      });
      continue;
    }
    const keys = byBucket.get(parsed.bucket) ?? new Map<string, string>();
    keys.set(parsed.key, objectId);
    byBucket.set(parsed.bucket, keys);
  }

  if (byBucket.size === 0) {
    return result;
  }

  const client = buildClient(store, requestTimeout);
  try {
    for (const [bucket, keyToObjectId] of byBucket) {
      const objects: ObjectIdentifier[] = [...keyToObjectId.keys()].map(
        (Key) => ({ Key })
      );

      // The client's request timeout ends when the headers arrive, so this limit
      // on the whole call is what ends an answer that stops partway. It gives
      // each attempt its own request timeout, less the wait before a retry.
      const callTimeout = requestTimeout * MAX_ATTEMPTS;
      const abortSignal = AbortSignal.timeout(callTimeout);
      let response: DeleteObjectsCommandOutput;
      try {
        response = await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: objects, Quiet: false }
          }),
          { abortSignal }
        );
      } catch (err) {
        // The SDK reports an abort as "Request aborted", whatever its reason.
        const reason = abortSignal.aborted
          ? `timed out after ${callTimeout} ms`
          : describeError(err);
        const message = `store ${store.id}: ${reason}`;
        for (const object_id of keyToObjectId.values()) {
          result.errors.push({ object_id, message });
        }
        continue;
      }

      for (const deleted of response.Deleted ?? []) {
        if (deleted.Key) {
          const objectId = keyToObjectId.get(deleted.Key);
          if (objectId) {
            result.deleted.push(objectId);
          }
        }
      }
      for (const error of response.Errors ?? []) {
        const objectId = error.Key ? keyToObjectId.get(error.Key) : undefined;
        result.errors.push({
          object_id: objectId ?? `${bucket}/${error.Key ?? ''}`,
          message: error.Message || error.Code || 'unknown delete error'
        });
      }
    }
  } finally {
    client.destroy();
  }

  return result;
};

// Delete from every store: an object may be in any of them, and a store answers
// success for a key it does not hold. A request that fails outright is reported
// as an error for each of its objects, and stops no other bucket or store. An
// object counts as deleted only when all removed it.
const deleteS3Objects = async (
  objectIds: string[],
  requestTimeout = REQUEST_TIMEOUT_MS
): Promise<DeleteS3ObjectsResult> => {
  const results = await Promise.all(
    stores().map((store) => deleteFromStore(store, objectIds, requestTimeout))
  );
  const errors = results.flatMap((r) => r.errors);
  const failed = new Set(errors.map((e) => e.object_id));
  return {
    deleted: results[0].deleted.filter((id) => !failed.has(id)),
    errors
  };
};

export default deleteS3Objects;
