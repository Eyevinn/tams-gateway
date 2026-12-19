import { Type } from '@sinclair/typebox';
import GetUrl from '../storage/GetUrl';

const Segment = Type.Object({
  object_id: Type.String(),
  // TAMS Timestamp "{sign?}{sec}:{ns}" (spec/schemas/timestamp.json): the offset
  // between the media file's sample timestamps and the segment timestamps
  // (segment ts - media object ts). Opaque and signed, so it is stored and
  // returned verbatim, never parsed; assumed 0:0 when absent. The pattern is the
  // spec Timestamp pattern, which rejects a non-timestamp value at body
  // validation (400), the same way the timerange pattern above does.
  ts_offset: Type.Optional(
    Type.String({
      pattern: '^-?(0|[1-9][0-9]*):(0|[1-9][0-9]{0,8})$'
    })
  ),
  // TAMS timerange "[<sec>:<ns>_<sec>:<ns>)" (TAI). Bounds are required for a segment.
  timerange: Type.String({
    pattern: '^[[(]?\\d+:\\d+_\\d+:\\d+[\\])]?$'
  }),
  get_urls: Type.Optional(Type.Array(GetUrl)),
  sample_count: Type.Optional(Type.Integer()),
  sample_offset: Type.Optional(Type.Integer())
});

export default Segment;
