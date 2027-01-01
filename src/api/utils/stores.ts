// The object stores media objects can live in. The S3_* / AWS_* environment is
// the default store. S3_SECONDARY_* adds a second one, addressed path-style on
// its own endpoint with its own credentials. An object has the same object_id
// ("<bucket>/<key>") in either store, so S3_BUCKET must exist in both, and an
// object may be in one or both. The gateway does not record which.

import { fromEnv } from '@aws-sdk/credential-providers';
import { DEFAULT_AWS_REGION } from '../../config';

export const DEFAULT_STORE_ID = '00000000-0000-4000-8000-000000000001';
export const SECONDARY_STORE_ID = '00000000-0000-4000-8000-000000000002';

export interface Store {
  id: string;
  // Undefined targets native AWS S3.
  endpoint?: string;
  region: string;
  credentials:
    | ReturnType<typeof fromEnv>
    | { accessKeyId: string; secretAccessKey: string };
}

// Every configured store, the default first. Read from the environment on each
// call.
export const stores = (): Store[] => {
  const env = process.env;
  const all: Store[] = [
    {
      id: DEFAULT_STORE_ID,
      endpoint: env.S3_ENDPOINT_URL,
      region: env.AWS_REGION || DEFAULT_AWS_REGION,
      credentials: fromEnv()
    }
  ];
  if (env.S3_SECONDARY_ENDPOINT_URL) {
    all.push({
      id: SECONDARY_STORE_ID,
      endpoint: env.S3_SECONDARY_ENDPOINT_URL,
      region: env.S3_SECONDARY_REGION || 'auto',
      credentials: {
        accessKeyId: env.S3_SECONDARY_ACCESS_KEY_ID ?? '',
        secretAccessKey: env.S3_SECONDARY_SECRET_ACCESS_KEY ?? ''
      }
    });
  }
  return all;
};
