import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import { flowsClient } from '../../../db/client';
import { Flow } from '../../../db/schemas/flows/Flow';
import ErrorResponse from '../../utils/error-response';
import stripDbFields from '../../../db/stripDbFields';
import { flowTimerange } from '../../utils/flowTimerange';

// The TimeRange pattern from the spec (schemas/timerange.json).
const TIMERANGE_PATTERN =
  '^(\\[|\\()?(-?(0|[1-9][0-9]*):(0|[1-9][0-9]{0,8}))?(_(-?(0|[1-9][0-9]*):(0|[1-9][0-9]{0,8}))?)?(\\]|\\))?$';

const opts = {
  schema: {
    tags: ['Flows'],
    description: 'Get flow',
    querystring: {
      type: 'object',
      properties: {
        // Include the flow's timerange, computed from its segments.
        include_timerange: { type: 'boolean', default: false },
        // Limit that timerange to the segments overlapping this one. Only
        // applies with include_timerange, as in the reference implementation.
        timerange: { type: 'string', pattern: TIMERANGE_PATTERN }
      }
    }
    // No response schema: the stored Flow is returned verbatim (minus _id/_rev)
    // so every spec field is preserved and the response validates against
    // flow.json. A narrower schema would silently drop format-specific fields.
  }
};

const GetFlowParams = Type.Object({
  id: Type.String()
});

const GetFlowQueries = Type.Object({
  include_timerange: Type.Optional(Type.Boolean()),
  timerange: Type.Optional(Type.String())
});

const getFlow: FastifyPluginCallback = (fastify, _, next) => {
  fastify.get<{
    Reply: Static<typeof Flow> | Static<typeof ErrorResponse>;
    Params: Static<typeof GetFlowParams>;
    Querystring: Static<typeof GetFlowQueries>;
  }>('/flows/:id', opts, async (request, reply) => {
    const flow = await flowsClient.get(request.params.id);

    const body = stripDbFields(flow);
    if (request.query.include_timerange) {
      body.timerange = await flowTimerange(
        request.params.id,
        request.query.timerange
      );
    }

    reply.code(200).send(body);
  });
  next();
};

export default getFlow;
