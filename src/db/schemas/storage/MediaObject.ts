import { Type } from '@sinclair/typebox';
import GetUrl from './GetUrl';
import { MediaObjectPutUrl } from './PutUrl';

const MediaObject = Type.Object({
  object_id: Type.String(),
  put_url: MediaObjectPutUrl,
  // Reads the object back before a segment registers it. Not in the TAMS spec.
  get_url: Type.Optional(GetUrl)
});

export default MediaObject;
