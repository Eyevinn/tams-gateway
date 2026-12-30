import { Type } from '@sinclair/typebox';

const GetUrl = Type.Object({
  url: Type.String(),
  label: Type.Optional(Type.String()),
  // The storage backend the URL points at (/service/storage-backends).
  storage_id: Type.Optional(Type.String())
});

export default GetUrl;
