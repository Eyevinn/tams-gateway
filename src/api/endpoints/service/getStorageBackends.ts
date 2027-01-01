import { FastifyPluginCallback } from 'fastify';
import { stores } from '../../utils/stores';

const opts = {
  schema: {
    tags: ['Service'],
    description: 'List the storage backends available on this service instance'
  }
};

// Describe each object store the gateway uses (utils/stores.ts), the default
// first. store_type is the only enum value the spec defines
// (http_object_store); provider is informative, derived from the endpoint host
// when there is one (e.g. MinIO on OSC) or "aws" against native S3.
const providerOf = (endpoint: string | undefined): string => {
  if (!endpoint) return 'aws';
  try {
    return new URL(endpoint).hostname;
  } catch {
    return 'custom';
  }
};

const getStorageBackends: FastifyPluginCallback = (fastify, _, next) => {
  fastify.get('/service/storage-backends', opts, async (_request, reply) => {
    const backends = stores().map(({ id, endpoint, region }, i) => ({
      id,
      label: process.env.S3_BUCKET,
      store_type: 'http_object_store',
      provider: providerOf(endpoint),
      region,
      store_product: 's3',
      default_storage: i === 0
    }));
    reply.code(200).send(backends);
  });
  next();
};

export default getStorageBackends;
