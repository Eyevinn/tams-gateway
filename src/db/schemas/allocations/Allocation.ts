import { Type, Static } from '@sinclair/typebox';
import DBProperties from '../common/DBProperties';

// An allocation record is written for every Media Object the gateway hands a
// presigned PUT URL for (POST /flows/{id}/storage). It records that the flow is
// entitled to register that object_id as a Flow Segment, and is removed the
// moment the object is registered (postSegments). Keyed by object_id (_id) so a
// whole batch of ids resolves in a single _all_docs fetch and a single bulk
// delete. See issue #126 and the TAMS "SHOULD reject registrations that
// reference a newly created Media Object not intended for the Flow" clause
// (spec/TimeAddressableMediaStore.yaml, POST /flows/{flowId}/segments).
export const Allocation = Type.Object({
  object_id: Type.String(),
  flow_id: Type.String(),
  // Epoch ms at which POST /flows/{id}/storage allocated the object.
  allocated_at: Type.Number()
});

export const DBAllocation = Type.Intersect([Allocation, DBProperties]);

export type DBAllocationDoc = Static<typeof DBAllocation>;

// The single cutover marker is stored in the allocations database under this
// reserved _id. object_ids are always `<bucket>/<key>` (they contain a slash),
// so a slash-free id can never collide with an allocation record.
export const CUTOVER_MARKER_ID = 'cutover';

// The cutover marker records when the allocations database (and therefore the
// registration guard) first went live. Objects allocated before that moment
// have no allocation record, so for a bounded window after it the guard accepts
// a record-less, never-registered object instead of rejecting it, so an upgrade
// does not strand objects allocated just before it. See initDatabases (written
// once, create-if-absent so restarts and multi-instance startup races never
// reset it) and runAllocationGuard in postSegments.
export const CutoverMarker = Type.Object({
  // Epoch ms at which the marker was first created. Fixed for the lifetime of
  // the deployment.
  created_at: Type.Number()
});

export const DBCutoverMarker = Type.Intersect([CutoverMarker, DBProperties]);

// The single allocation-GC lease is stored in the allocations database under
// this reserved _id. Like the cutover marker it is slash-free, so it never
// collides with an allocation record (object_ids always contain a slash), and
// having no allocated_at field it is never returned by the GC sweep selector
// (which is backed by the allocated_at index).
export const GC_LEASE_ID = 'gc_lease';

// The allocation GC worker holds this single lease so only one instance sweeps
// at a time. owner is the holder's per-process id; lease_expiry (ISO-8601) is
// when another instance may take it over. See allocationGcWorker.ts and the
// deletion worker's per-request lease it mirrors.
export const GcLease = Type.Object({
  owner: Type.String(),
  lease_expiry: Type.String()
});

export const DBGcLease = Type.Intersect([GcLease, DBProperties]);

export type DBGcLeaseDoc = Static<typeof DBGcLease>;

// Build the persisted GC lease document.
export const buildGcLease = (
  owner: string,
  leaseExpiry: string,
  rev?: string
): DBGcLeaseDoc => ({
  _id: GC_LEASE_ID,
  ...(rev ? { _rev: rev } : {}),
  owner,
  lease_expiry: leaseExpiry
});

// A document in the allocations database is an allocation record (keyed by
// object_id), the single cutover marker (CUTOVER_MARKER_ID), or the single GC
// lease (GC_LEASE_ID).
export const AllocationDoc = Type.Union([
  DBAllocation,
  DBCutoverMarker,
  DBGcLease
]);

export type AllocationDocType = Static<typeof AllocationDoc>;

// Build the persisted cutover marker document for a given creation time.
export const buildCutoverMarker = (
  createdAt: number
): Static<typeof DBCutoverMarker> => ({
  _id: CUTOVER_MARKER_ID,
  created_at: createdAt
});

// Build the persisted allocation record for an allocated object.
export const buildAllocation = (
  objectId: string,
  flowId: string,
  allocatedAt: number
): DBAllocationDoc => ({
  _id: objectId,
  object_id: objectId,
  flow_id: flowId,
  allocated_at: allocatedAt
});
