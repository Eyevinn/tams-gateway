import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import ErrorResponse from '../../utils/error-response';
import { Storage } from '../../../db/schemas/storage/Storage';
import { v4 as uuidv4 } from 'uuid';
import createS3URL from '../../utils/createS3URL';
import { stores } from '../../utils/stores';
import httpError from '../../utils/http-error';
import { DEFAULT_S3_PUT_URL_TTL } from '../../../config';
import { allocationsClient } from '../../../db/client';
import { buildAllocation } from '../../../db/schemas/allocations/Allocation';
import withCouchRetry from '../../../db/withCouchRetry';
import {
  GC_SWEEP_INTERVAL_SEC,
  MIN_OBJECT_TIMEOUT_SEC
} from '../../utils/minObjectTimeout';

const PostStorageErrorBody = Type.Intersect([
  ErrorResponse,
  Type.Object({ id: Type.String() })
]);

// Server-side cap on how many media objects one request may allocate. Without
// an upper bound, a large `limit` makes the allocation loop below run unbounded
// and OOM the process (a real DoS, surfaced by conformance fuzzing sending huge
// limits). Over-limit requests are rejected with 400 by schema validation.
const MAX_LIMIT = 1000;

const PostStorageBody = Type.Object({
  // The spec sets no minimum; allow 0 (request no objects) to stay compatible.
  // `maximum` is a server-side DoS guard (see MAX_LIMIT), not a spec value.
  limit: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_LIMIT })),
  content_type: Type.Optional(Type.String()),
  // The storage backend to allocate in (/service/storage-backends); the default
  // store when absent.
  storage_id: Type.Optional(Type.String())
});

const PostStorageReply = Storage;

const PostStorageParams = Type.Object({
  id: Type.String()
});

const opts = {
  schema: {
    tags: ['Storage & Segments'],
    description:
      'Allocate media object storage and return presigned PUT and GET URLs',
    body: PostStorageBody,
    response: {
      201: PostStorageReply
    }
  }
};

const DEFAULT_LIMIT = 1;
const DEFAULT_CONTENT_TYPE = 'video/mp2t';

// Endpoint plugins read runtime config from the environment directly (same
// pattern as createS3URL and getHlsPlaylist), so the PUT URL TTL is resolved
// here rather than threaded through the API builder. 900s matches the SDK
// default, so the lifetime is unchanged unless S3_PUT_URL_TTL is set (#129).
const s3PutUrlTtl = (): number =>
  process.env.S3_PUT_URL_TTL
    ? Number(process.env.S3_PUT_URL_TTL)
    : DEFAULT_S3_PUT_URL_TTL;

// The GET URL lasts as long as the PUT URL, and at least until the allocation GC
// may reclaim an object that was never registered.
const s3GetUrlTtl = (): number =>
  Math.max(s3PutUrlTtl(), MIN_OBJECT_TIMEOUT_SEC + GC_SWEEP_INTERVAL_SEC);

// Map a media object's content type to a file extension so new object keys
// (and therefore their presigned GET URLs) carry one. ffmpeg 8's HLS demuxer
// rejects segment URIs without a known extension by default. Unknown content
// types get no extension; object_id is opaque to clients (spec/schemas/
// flow-storage.json) so this stays backwards compatible.
const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  'video/mp2t': '.ts',
  'video/mp4': '.mp4'
};

// Allocate media objects in the pre-provisioned bucket (S3_BUCKET) and return
// presigned PUT URLs. The bucket must already exist; the gateway never creates
// buckets. object_id is `<bucket>/<key>` so the same value resolves to a GET
// URL when segments are listed. Each object also carries a presigned GET URL, so
// a client can check the upload before it registers a segment.
const postStorage: FastifyPluginCallback = (fastify, _, next) => {
  fastify.post<{
    Body: Static<typeof PostStorageBody>;
    Reply: Static<typeof PostStorageReply | typeof PostStorageErrorBody>;
    Params: Static<typeof PostStorageParams>;
  }>('/flows/:id/storage', opts, async (request, reply) => {
    const { id } = request.params;
    const bucket = process.env.S3_BUCKET as string;
    const { storage_id } = request.body;
    const store =
      storage_id === undefined
        ? stores()[0]
        : stores().find((s) => s.id === storage_id);
    if (!store) throw httpError(400, `Unknown storage_id "${storage_id}"`);
    const limit = request.body.limit ?? DEFAULT_LIMIT;
    const contentType = request.body.content_type ?? DEFAULT_CONTENT_TYPE;

    const extension = EXTENSION_BY_CONTENT_TYPE[contentType] ?? '';

    const media_objects = [];
    for (let i = 0; i < limit; i++) {
      const object_id = `${bucket}/${uuidv4()}${extension}`;
      media_objects.push({
        object_id,
        put_url: {
          url: await createS3URL(
            'PUT',
            object_id,
            { expiresIn: s3PutUrlTtl() },
            store
          ),
          'content-type': contentType
        },
        get_url: {
          url: await createS3URL(
            'GET',
            object_id,
            { expiresIn: s3GetUrlTtl() },
            store
          ),
          storage_id: store.id
        }
      });
    }

    // Record an allocation for each object this flow is now entitled to register
    // as a segment (issue #126). One bulk request for the whole batch. The write
    // must succeed before the URLs are handed out: without the record the client
    // would upload and then be rejected at registration, so a failure here fails
    // the allocation rather than returning unusable URLs.
    if (media_objects.length > 0) {
      const allocatedAt = Date.now();
      const docs = media_objects.map((m) =>
        buildAllocation(m.object_id, id, allocatedAt)
      );
      await withCouchRetry(() => allocationsClient.bulk({ docs }));
    }

    // Per the TAMS spec, allocated storage locations are returned with 201.
    reply.code(201).send({ media_objects });
  });
  next();
};

export default postStorage;
