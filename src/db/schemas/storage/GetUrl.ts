import { Type } from '@sinclair/typebox';

const GetUrl = Type.Object({
  url: Type.String(),
  label: Type.Optional(Type.String()),
  // object-core.json: "If this parameter is unset, the URL is NOT pre-signed."
  presigned: Type.Optional(Type.Boolean()),
  // The storage backend the URL points at (/service/storage-backends).
  storage_id: Type.Optional(Type.String())
});

export default GetUrl;
