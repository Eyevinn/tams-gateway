import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock
} from 'vitest';

const send = vi.fn();
const destroy = vi.fn();

vi.mock('@aws-sdk/client-s3', () => ({
  // S3Client is constructed with `new`, so the mock must be constructible.
  S3Client: class {
    constructor(readonly config: { endpoint?: string }) {}
    send(command: unknown) {
      return send(command, this.config);
    }
    destroy = destroy;
  },
  // Capture the command input so assertions can read Bucket/Delete.
  DeleteObjectsCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
}));
vi.mock('@aws-sdk/credential-providers', () => ({
  fromEnv: vi.fn(() => ({}))
}));

import deleteS3Objects from './deleteS3Objects';

const sendMock = send as Mock;

// Each send() call receives a DeleteObjectsCommand instance; the mock command
// stores its constructor argument on `.input`.
const commandInput = (callIndex: number) =>
  sendMock.mock.calls[callIndex][0].input;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('deleteS3Objects', () => {
  it('returns immediately for an empty list without calling S3', async () => {
    const result = await deleteS3Objects([]);
    expect(result).toEqual({ deleted: [], errors: [] });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('issues one bulk DeleteObjects per bucket with the parsed keys', async () => {
    sendMock.mockResolvedValue({
      Deleted: [{ Key: 'obj-1' }, { Key: 'nested/obj-2' }],
      Errors: []
    });

    const result = await deleteS3Objects([
      'tams-bucket/obj-1',
      'tams-bucket/nested/obj-2'
    ]);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const input = commandInput(0);
    expect(input.Bucket).toBe('tams-bucket');
    expect(input.Delete.Objects).toEqual([
      { Key: 'obj-1' },
      { Key: 'nested/obj-2' }
    ]);
    expect(result.deleted.sort()).toEqual([
      'tams-bucket/nested/obj-2',
      'tams-bucket/obj-1'
    ]);
    expect(result.errors).toEqual([]);
    expect(destroy).toHaveBeenCalled();
  });

  it('splits objects across buckets into separate requests', async () => {
    sendMock
      .mockResolvedValueOnce({ Deleted: [{ Key: 'a' }], Errors: [] })
      .mockResolvedValueOnce({ Deleted: [{ Key: 'b' }], Errors: [] });

    const result = await deleteS3Objects(['bucket-x/a', 'bucket-y/b']);

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(result.deleted.sort()).toEqual(['bucket-x/a', 'bucket-y/b']);
  });

  it('still deletes from the other buckets when one request fails', async () => {
    sendMock
      .mockRejectedValueOnce(new Error('NoSuchBucket'))
      .mockResolvedValueOnce({ Deleted: [{ Key: 'b' }], Errors: [] });

    const result = await deleteS3Objects(['gone/a', 'bucket-y/b']);

    expect(result.deleted).toEqual(['bucket-y/b']);
    expect(result.errors.map((e) => e.object_id)).toEqual(['gone/a']);
  });

  it('reports per-object errors returned by the store', async () => {
    sendMock.mockResolvedValue({
      Deleted: [{ Key: 'ok' }],
      Errors: [{ Key: 'bad', Message: 'AccessDenied' }]
    });

    const result = await deleteS3Objects(['b/ok', 'b/bad']);

    expect(result.deleted).toEqual(['b/ok']);
    expect(result.errors).toEqual([
      { object_id: 'b/bad', message: 'AccessDenied' }
    ]);
  });

  // What Node raises when every address of a host refuses the connection.
  it('says why a request failed when the error has no message', async () => {
    sendMock.mockRejectedValue(
      Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })
    );

    const { errors } = await deleteS3Objects(['b/a']);

    expect(errors[0].message).toMatch(/: ECONNREFUSED$/);
  });

  it('falls back to the code of a per-object error with an empty message', async () => {
    sendMock.mockResolvedValue({
      Errors: [{ Key: 'a', Code: 'AccessDenied', Message: '' }]
    });

    const { errors } = await deleteS3Objects(['b/a']);

    expect(errors[0].message).toBe('AccessDenied');
  });

  it('rejects malformed object_ids without sending them to S3', async () => {
    sendMock.mockResolvedValue({ Deleted: [{ Key: 'ok' }], Errors: [] });

    const result = await deleteS3Objects(['no-slash', 'b/ok', 'trailing/']);

    // Only the well-formed id is sent.
    const input = commandInput(0);
    expect(input.Delete.Objects).toEqual([{ Key: 'ok' }]);
    expect(result.deleted).toEqual(['b/ok']);
    expect(result.errors.map((e) => e.object_id).sort()).toEqual([
      'no-slash',
      'trailing/'
    ]);
  });
});

describe('deleteS3Objects with a second store', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.S3_SECONDARY_ENDPOINT_URL = 'https://second.example.com';
    process.env.S3_SECONDARY_ACCESS_KEY_ID = 'AKIASECOND';
    process.env.S3_SECONDARY_SECRET_ACCESS_KEY = 'secondsecretvalue';
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('deletes from both stores', async () => {
    sendMock.mockResolvedValue({ Deleted: [{ Key: 'a' }], Errors: [] });

    const result = await deleteS3Objects(['b/a']);

    expect(sendMock.mock.calls.map(([, config]) => config.endpoint)).toEqual([
      process.env.S3_ENDPOINT_URL,
      'https://second.example.com'
    ]);
    expect(result).toEqual({ deleted: ['b/a'], errors: [] });
  });

  it('still deletes from the default store when the second is unreachable', async () => {
    sendMock.mockImplementation(async (_command, config) => {
      if (config.endpoint === 'https://second.example.com')
        throw new Error('ECONNREFUSED');
      return { Deleted: [{ Key: 'a' }], Errors: [] };
    });

    const result = await deleteS3Objects(['b/a']);

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(result.deleted).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].object_id).toBe('b/a');
    expect(result.errors[0].message).toContain('ECONNREFUSED');
  });
});
