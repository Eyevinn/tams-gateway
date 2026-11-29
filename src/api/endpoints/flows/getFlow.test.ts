import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import fastify, { FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';

vi.mock('../../../db/client', () => ({
  flowsClient: { get: vi.fn() }
}));

vi.mock('../../utils/flowTimerange', () => ({
  flowTimerange: vi.fn()
}));

import { flowsClient } from '../../../db/client';
import { flowTimerange } from '../../utils/flowTimerange';
import getFlow from './getFlow';

const flows = flowsClient as unknown as { get: Mock };
const timerange = flowTimerange as unknown as Mock;

const buildApp = (): FastifyInstance => {
  const app = fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.register(getFlow);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getFlow', () => {
  it('returns the stored flow verbatim without CouchDB _id/_rev', async () => {
    // An audio flow whose essence_parameters (sample_rate/channels) are not in
    // the gateway's flat schema: returning verbatim keeps them so the response
    // still validates against flow.json.
    flows.get.mockResolvedValue({
      _id: 'flow-1',
      _rev: '3-abc',
      id: 'flow-1',
      source_id: 'src-1',
      format: 'urn:x-nmos:format:audio',
      codec: 'audio/aac',
      essence_parameters: { sample_rate: 48000, channels: 2 }
    });

    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/flows/flow-1' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body._id).toBeUndefined();
    expect(body._rev).toBeUndefined();
    expect(body.essence_parameters).toEqual({
      sample_rate: 48000,
      channels: 2
    });
    await app.close();
  });

  const request = async (url: string) => {
    flows.get.mockResolvedValue({ _id: 'flow-1', _rev: '1-a', id: 'flow-1' });
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url });
    await app.close();
    return res;
  };

  it('includes the timerange computed for the timerange parameter', async () => {
    timerange.mockResolvedValue('[10:0_14:0)');

    const res = await request(
      '/flows/flow-1?include_timerange=true&timerange=[11:0_13:0)'
    );

    expect(res.json().timerange).toBe('[10:0_14:0)');
    expect(timerange).toHaveBeenCalledWith('flow-1', '[11:0_13:0)');
  });

  it.each([
    '/flows/flow-1',
    '/flows/flow-1?include_timerange=false',
    '/flows/flow-1?timerange=[11:0_13:0)'
  ])('omits the timerange for %s', async (url) => {
    const res = await request(url);

    expect(res.json().timerange).toBeUndefined();
    expect(timerange).not.toHaveBeenCalled();
  });

  it('rejects an invalid timerange parameter with 400', async () => {
    const res = await request(
      '/flows/flow-1?include_timerange=true&timerange=x'
    );

    expect(res.statusCode).toBe(400);
  });
});
