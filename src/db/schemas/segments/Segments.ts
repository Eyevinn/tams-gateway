import { Type } from '@sinclair/typebox';
import Segment from './Segment';
import DBProperties from '../common/DBProperties';

// One CouchDB document per segment. flow_id groups a flow's segments and the
// sortable ts_start/ts_end keys back the Mango index used for timerange queries.
const DBSegment = Type.Intersect([
  Segment,
  DBProperties,
  Type.Object({
    flow_id: Type.String(),
    ts_start: Type.String(),
    ts_end: Type.String(),
    // Epoch ms at which the gateway registered the segment (postSegments).
    // Internal: never returned by the API; read time minus this is the
    // index/visibility latency. Absent on segments stored before it existed.
    registered_at: Type.Optional(Type.Number())
  })
]);

export { DBSegment };
