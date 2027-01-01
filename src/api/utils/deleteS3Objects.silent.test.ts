import {
  createServer,
  type RequestListener,
  type Server,
  type ServerResponse
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';

import deleteS3Objects from './deleteS3Objects';

const servers: Server[] = [];
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const useStore = async (handler: RequestListener): Promise<void> => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv('S3_ENDPOINT_URL', await listen(createServer(handler)));
};
const DELETED = '<DeleteResult><Deleted><Key>o1</Key></Deleted></DeleteResult>';
const answer = (res: ServerResponse): void => {
  res.setHeader('content-type', 'application/xml');
  res.end(DELETED);
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

// The real S3 client, so that the limit is shown to cut its requests.
it.each<[string, RequestListener]>([
  ['never answers', () => {}],
  [
    'stalls partway through its answer',
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.write('<DeleteResult><Deleted>');
    }
  ]
])('reports the objects of a store that %s as failed', async (_, stalled) => {
  const deleted = vi.fn();
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv(
    'S3_ENDPOINT_URL',
    await listen(
      createServer((_req, res) => {
        deleted();
        res.setHeader('content-type', 'application/xml');
        res.end(
          '<DeleteResult><Deleted><Key>o1</Key></Deleted></DeleteResult>'
        );
      })
    )
  );
  vi.stubEnv('S3_SECONDARY_ENDPOINT_URL', await listen(createServer(stalled)));
  vi.stubEnv('S3_SECONDARY_ACCESS_KEY_ID', 'test');
  vi.stubEnv('S3_SECONDARY_SECRET_ACCESS_KEY', 'test');

  const result = await deleteS3Objects(['b/o1'], 200);

  expect(deleted).toHaveBeenCalledOnce();
  expect(result.deleted).toEqual([]);
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].object_id).toBe('b/o1');
});

it('reports a store that never answers as timed out', async () => {
  await useStore(() => {});

  const { errors } = await deleteS3Objects(['b/o1'], 200);

  expect(errors.map((e) => e.message)).toEqual([
    expect.stringContaining('timed out after 400 ms')
  ]);
});

it('gives up on an answer that stops partway, as timed out', async () => {
  await useStore((_req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.write('<DeleteResult>');
  });

  const result = await deleteS3Objects(['b/o1'], 200);

  expect(result.deleted).toEqual([]);
  expect(result.errors).toEqual([
    {
      object_id: 'b/o1',
      message: expect.stringContaining('timed out after 400 ms')
    }
  ]);
});

it('gives the second attempt its own time after a silent first', async () => {
  let requests = 0;
  await useStore((_req, res) => {
    if (++requests > 1) setTimeout(() => answer(res), 200);
  });

  const result = await deleteS3Objects(['b/o1'], 500);

  expect(requests).toBe(2);
  expect(result).toEqual({ deleted: ['b/o1'], errors: [] });
});

it('accepts an answer that starts in time and takes longer to finish', async () => {
  await useStore((_req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.write('<?xml version="1.0"?>');
    setTimeout(() => res.end(DELETED), 600);
  });

  const result = await deleteS3Objects(['b/o1'], 400);

  expect(result).toEqual({ deleted: ['b/o1'], errors: [] });
});
