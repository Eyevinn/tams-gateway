<h1 align="center">
  TAMS Gateway
</h1>

<div align="center">
  The Time-addressable Media Store (TAMS) stores segmented media flows by combining a media store that holds the individual media flow segments with a service that provides a database index for these segments.
</div>

<p align="center">
  <img src="./src/assets/flow.png" width="350" title="Flow">
</p>

## Requirements

Node.js >= 20 ( LTS )  
A couchDB database (https://www.liivo.ai/service/apache-couchdb.html)  
An S3 Storage (https://www.liivo.ai/service/minio-minio.html)

## Deploy on Open Source Cloud

TAMS Gateway is available as a managed service on
[Eyevinn Open Source Cloud](https://www.liivo.ai/service/eyevinn-tams-gateway.html),
so you can run it without setting up a local environment.

### Option 1: One-click solution (recommended)

The [TAMS Gateway solution](https://github.com/EyevinnOSC/terraform-examples/tree/main/examples/tams-pipeline)
deploys the complete stack, the gateway plus its CouchDB segment index and a
MinIO bucket for media, in a single step. You supply an instance name, a bucket
name, and the MinIO and CouchDB credentials, and the solution provisions all
three services and wires them together. This is the fastest way to a running
gateway and is the recommended path.

### Option 2: Manual setup

If you prefer to provision the pieces yourself, the gateway needs two backing
services, which you also run on Open Source Cloud:

- A CouchDB database (https://www.liivo.ai/service/apache-couchdb.html) for the segment index.
- An S3-compatible bucket on MinIO (https://www.liivo.ai/service/minio-minio.html) for the media segments. The `S3_BUCKET` must already exist.

Create those two first, then deploy the gateway and point it at them with the
same environment variables shown below. When the gateway runs behind the OSC
ingress gate, leave `API_TOKEN` unset and let the gate authenticate callers (see
[Authentication](#authentication)).

## Installation / Usage

Install dependencies

```
pnpm install
```

Create an .env file based on the .env.sample file in the root of the project. Add to it:

```
DB_URL=<DB_URL>
DB_USERNAME=<DB_USERNAME>
DB_PASSWORD=<DB_PASSWORD>
S3_ENDPOINT_URL=<S3_ENDPOINT_URL>
S3_BUCKET=<S3_BUCKET>
AWS_ACCESS_KEY_ID=<ACCESS_KEY_ID>
AWS_SECRET_ACCESS_KEY=<SECRET_ACCESS_KEY>
API_TOKEN=<API_TOKEN>
```

`S3_BUCKET` must already exist; the gateway allocates object keys within it and
never creates buckets.

To use a second S3-compatible store beside the default one, set
`S3_SECONDARY_ENDPOINT_URL`, `S3_SECONDARY_ACCESS_KEY_ID` and
`S3_SECONDARY_SECRET_ACCESS_KEY` (and `S3_SECONDARY_REGION`, default `auto`). A
bucket named `S3_BUCKET` must exist there too. Allocate in it by passing its
`storage_id` (see `/service/storage-backends`) to `POST /flows/{id}/storage`.
Segments list one `get_urls` entry per store, the default store first; an object
may be in only one of them, so try them in order. Add `verbose_storage=true` to
the segment listing to get each entry's `storage_id`. Deletes go to both. HLS
output uses the default store only.

Optional variables: `PORT` (default `8000`), `AWS_REGION` (default
`eu-north-1`), `CORS_ORIGIN` (comma-separated allowlist), `LOG_LEVEL`,
`ENABLE_UI` (default `true`, serves the inspector UI at `/ui`), `HLS_URL_TTL`
(default `21600`, presigned segment-URL lifetime in seconds for HLS output),
`S3_PUT_URL_TTL` (default `900`, presigned PUT-URL lifetime in seconds for storage
allocated by `POST /flows/{id}/storage`; raise it for writers that may stay offline
longer than 15 minutes before finishing an upload),
`LIVE_RECENCY_WINDOW` (default `30`, seconds within which the latest segment marks
a flow live), `LIVE_WINDOW_SEC` (default `300`, span in seconds of the live
HLS playlist DVR window ending at the live edge) and `WEBHOOK_TIMEOUT_MS` (default
`5000`, per-webhook delivery timeout in milliseconds for outbound event POSTs).

### Background workers

The gateway runs two in-process background workers, started at startup and
stopped on shutdown. They coordinate across instances through CouchDB leases, so
it is safe to run several gateway instances.

- **Deletion worker** drains asynchronous Flow Delete Requests (the `202` from
  `DELETE /flows/{id}` and `DELETE /flows/{id}/segments`) to completion
  server-side. Tunables: `DELETION_WORKER_POLL_MS` (default `2000`, idle poll
  interval), `DELETION_WORKER_LEASE_MS` (default `30000`, per-request lease
  duration) and `DELETION_WORKER_LEASE_RENEW_MS` (default `10000`, lease renewal
  interval while a deletion runs).
- **Allocation GC worker** garbage collects Media Objects that were allocated by
  `POST /flows/{id}/storage` but never registered as Flow Segments, so
  allocated-but-unregistered objects do not leak. It sweeps for allocation
  records older than the advertised `min_object_timeout` plus one sweep interval
  and reclaims each object no surviving segment references. Each sweep first
  retries the objects a store failed to delete, whichever worker deleted them;
  their ids are kept in the `pending_reclaims` database. Tunables:
  `ALLOCATION_GC_POLL_MS` (default `300000`, sweep interval) and
  `ALLOCATION_GC_LEASE_MS` (default equals the sweep interval, sweep lease
  duration).

HTTP server timeouts (milliseconds): `KEEP_ALIVE_TIMEOUT_MS` (default `65000`,
how long an idle keep-alive connection is held open; Node's own default of 5 s is
shorter than typical ingress idle timeouts, which makes clients reuse sockets the
gateway has already closed), `REQUEST_TIMEOUT_MS` (default `300000`, time allowed
to receive a whole request, `0` disables) and `CONNECTION_TIMEOUT_MS` (default
`0`, socket inactivity timeout, `0` disables). The gateway keeps Node's
`headersTimeout` above `KEEP_ALIVE_TIMEOUT_MS` as Node requires.

Long-poll for new segments (gateway extension, not part of the TAMS spec):
`GET /flows/{id}/segments?wait_ms=<ms>&newer_than=<sec>:<nanosec>` answers like
a plain listing, but when the flow has no segment ending after `newer_than` (a
TAI timestamp, the format used in timeranges) it holds the request until a
segment is registered for that flow or `wait_ms` elapses, so a live reader sees a
new segment the moment it is registered instead of up to one poll interval later.
On timeout it answers with the current result. Without both parameters, or when
something newer already exists, it answers immediately. Example:
`GET /flows/<flow-id>/segments?timerange=[1700000000:0_&wait_ms=20000&newer_than=1700000012:0`.
Settings: `LONG_POLL_MAX_WAIT_MS` (default `25000`, a larger `wait_ms` is clamped
to it; keep it below your ingress idle timeout and `KEEP_ALIVE_TIMEOUT_MS`, `0`
disables the feature), `LONG_POLL_MAX_WAITERS` (default `1000`, requests held at
once) and `LONG_POLL_MAX_WAITERS_PER_FLOW` (default `200`). A request over a cap
is answered immediately as if `wait_ms` was absent. The held time is reported as
`held` in `Server-Timing` and the timing log. Held requests live in memory, and a
held reader is woken both by a segment registered through this instance and, across
instances, by the segments changes feed (see below), so a reader held on one
instance is woken no matter which instance stored the segment.

Live edge in memory: the gateway keeps each flow's newest 64 segments in memory
and answers `GET /flows/{id}/segments?reverse_order=true&limit=<n>` (no
`timerange`, no `page`, `limit` below 64) and the long-poll's "is there something
newer" check from there, so a live reader does not wait for CouchDB's index to
take in the writes of a busy flow. A flow's entry is filled by a normal read,
updated by every segment registered through this instance, and kept in step with
the other instances by following the segments `_changes` feed: a segment
registered or deleted through any instance reaches every instance's live edge, so
several instances behind one address give the same answers as one. When the feed
is not connected or has fallen behind, the read bypasses the live edge and goes to
CouchDB, so answers stay correct and only slower; any other listing always goes to
CouchDB. `SEGMENT_LIVE_CACHE=false` turns the live edge off (default on), which
also stops following the feed. The step shows as `memory` in `Server-Timing`.

If you are using the couchDB and Minio services from OSC then this file will look like:

```
DB_URL=<LINK TO OSC COUCHDB SERVICE>
DB_USERNAME=admin
DB_PASSWORD=<AdminPassword>
S3_ENDPOINT_URL=<LINK TO OSC MINIO SERVICES>
AWS_ACCESS_KEY_ID=<RootUSer> //Set when creating OSC Minio Service
AWS_SECRET_ACCESS_KEY=<RootPassword> //Set when creating OSC Minio Service
```

Inside OSC, use the CouchDB instance's cluster-internal address (shown on the
instance's page) as `DB_URL` instead of its public one, so database traffic skips
the ingress. Keep `S3_ENDPOINT_URL` public: the gateway puts it in the download
and upload links it hands to clients, and they reach storage from outside. The
start-up log prints the database address with the user name and password masked.

To start TAMS-Gateway

```
pnpm start
```

The API is then running on http://localhost:8000

## Development

To start TAMS-Gateway in development mode

```
pnpm dev
```

The API is then running on http://localhost:8000

## API

Once the server is running, interactive API documentation (Swagger UI) is
available at `http://localhost:8000/docs`.

The gateway exposes the TAMS resources:

| Method & path                                       | Description                                               |
| --------------------------------------------------- | --------------------------------------------------------- |
| `GET /`                                             | Healthcheck (browser is redirected to `/ui` when enabled) |
| `PUT /flows/{id}`                                   | Create or update a flow (and its source)                  |
| `GET /flows`                                        | List flows                                                |
| `GET /flows/{id}`                                   | Get a flow                                                |
| `DELETE /flows/{id}`                                | Delete a flow and its segments                            |
| `GET /sources`                                      | List sources                                              |
| `GET /sources/{id}`                                 | Get a source                                              |
| `POST /flows/{id}/storage`                          | Allocate storage and get presigned PUT and GET URLs       |
| `POST /flows/{id}/segments`                         | Register a segment for a flow                             |
| `GET /flows/{id}/segments?timerange=[start_end)`    | List a flow's segments, optionally filtered by range      |
| `DELETE /flows/{id}/segments?timerange=[start_end)` | Delete segments completely covered by the timerange       |
| `GET /flow-delete-requests`                         | List flow segment deletion requests                       |
| `GET /flow-delete-requests/{requestId}`             | Get a deletion request                                    |
| `GET /flows/{id}/output.m3u8?type=live\|vod`        | Playable HLS media playlist for a flow's TS segments      |
| `GET /service`                                      | Service descriptor (advertises supported event streams)   |
| `GET /service/storage-backends`                     | List the object-store backends available                  |
| `POST /service/webhooks`                            | Register a webhook for event notifications                |
| `GET /service/webhooks`                             | List registered webhooks                                  |
| `GET /service/webhooks/{webhookId}`                 | Get a webhook                                             |
| `PUT /service/webhooks/{webhookId}`                 | Update a webhook                                          |
| `DELETE /service/webhooks/{webhookId}`              | Delete a webhook                                          |

Segments are time-addressed using the TAMS timerange format
`[<seconds>:<nanoseconds>_<seconds>:<nanoseconds>)` (TAI). On startup the
gateway creates the required CouchDB databases and the segment index
automatically.

`POST /flows/{id}/storage` records an allocation for every Media Object it hands
a presigned PUT URL for in a dedicated `allocations` database (keyed by
`object_id`). `POST /flows/{id}/segments` then only registers an object this flow
was allocated, or one already registered as a segment in another flow (allowed
cross-flow reuse); the allocation record is removed when the object is
registered. Each allocated object also has a `get_url` (gateway extension, not
part of the TAMS spec), a presigned GET URL in the same store as its PUT URL, so a
client can check an upload before it registers the segment. It lasts as long as
the gateway keeps an unregistered object (20 minutes by default), up to 7 days. It
is signed for GET only, so a HEAD request on it is refused. Objects allocated just
before an upgrade to this behaviour have no record, so for a short cutover window
after the `allocations` database is first created a record-less, never-registered
object is still accepted. An object whose record has been removed is not accepted
this way.

`GET /flows/{id}/segments` is paged: pass `limit` to cap the page size, and follow
the `Link: <...>; rel="next"` response header (or pass the `X-Paging-NextKey` value
back as the `page` query parameter) to read the next page. Responses also carry
`X-Paging-Limit`, `X-Paging-Count`, `X-Paging-Reverse-Order` and `X-Paging-Timerange`.

Individual flow and source properties can be read and edited without a full
`PUT`: `GET`/`PUT`/`DELETE /flows/{id}/{property}` for `description`, `label`,
`max_bit_rate`, `avg_bit_rate`, `flow_collection` (and `GET`/`PUT
/flows/{id}/read_only`), and `description` / `label` for sources. Tags are
managed at `GET /{resource}/{id}/tags` (the whole map) and
`GET`/`PUT`/`DELETE /{resource}/{id}/tags/{name}` (one tag). Writes to a
read-only flow return `403`.

## HLS output

`GET /flows/{id}/output.m3u8` synthesises an HLS media playlist on the fly from a
flow's MPEG-TS segments, so any TS flow is directly playable in a standard HLS
client (hls.js, Safari, Omakase Player, ...). Segment URIs are presigned object
URLs served straight from the store.

- `?type=vod`: a complete playlist ending with `#EXT-X-ENDLIST`.
- `?type=live`: the latest segments at the live edge, no end tag, advancing on
  reload. When `type` is omitted the gateway picks live/VOD heuristically; pass it
  explicitly for predictable behaviour.
- `?timerange=[start_end)` restricts to a window; `?limit=N` caps the segment count.

Only MPEG-TS (H.264/AAC) flows are playable; others return `415`. Browser playback
also needs a CORS policy on the object store allowing `GET` + `Range` from the
player origin.

New object keys carry a file extension derived from the content type
(`video/mp2t` becomes `.ts`, `video/mp4` becomes `.mp4`), so segment URIs in
`output.m3u8` are directly playable by ffmpeg 8. Objects written before this
change have no extension; ffmpeg 8's HLS demuxer rejects such segment URIs by
default, so read those playlists with `-extension_picky 0`. Existing objects are
not migrated. hls.js is unaffected.

## Webhooks (event notifications)

The gateway can notify external services of changes via webhooks (TAMS event
notifications). Register a webhook with `POST /service/webhooks`:

```json
{
  "url": "https://hook.example.com",
  "api_key_name": "Authorization",
  "api_key_value": "Bearer <token>",
  "events": ["flows/created", "flows/segments_added"]
}
```

The gateway then POSTs a JSON body `{ event_timestamp, event_type, event }` to the
registered `url` for each subscribed event, setting the `api_key_name` header to
`api_key_value` when both are given. Supported event types: `flows/created`,
`flows/updated`, `flows/deleted`, `flows/segments_added`,
`flows/segments_deleted`, `sources/created`, `sources/updated` (and
`sources/deleted` once source deletion lands). Delivery can be scoped with the
`flow_ids` / `source_ids` filters. The `api_key_value` secret is stored but never returned by
any `GET`. Whether webhooks are supported is advertised in
`event_stream_mechanisms` on `GET /service`.

Delivery is best-effort with a per-webhook timeout (`WEBHOOK_TIMEOUT_MS`); a slow
or failing subscriber never blocks or fails the API request that triggered the
event. `flows/segments_added` is sent after the segment POST has been answered.
The list of active webhooks is cached in memory for `WEBHOOK_CACHE_TTL_MS`
(default `5000`, `0` disables the cache) and the cache is cleared whenever a
webhook is created, updated or deleted through the API; a change made by another
gateway instance or directly in the database takes effect within the TTL. As a
basic SSRF mitigation, delivery to non-HTTP(S) URLs and the cloud
metadata address is refused.

## Request timing

`POST /flows/{id}/segments` and `GET /flows/{id}/segments` report where the time
went in a `Server-Timing` response header and in one structured log line per
request (`timingMs`). Steps: `bulk` and `revs` (rev lookup, only on a re-post) for
POST, `window`, `find` and `sign` for GET. The POST log line also carries
`webhooks`, which runs after the reply. Each registered segment document stores a
`registered_at` epoch-millisecond write time (internal, never returned by the
API); the GET log line reports `newestSegmentAgeMs`, the age of the newest
returned segment, to measure how soon a segment becomes visible.

## Inspector UI

A built-in, read-only inspector is served at `/ui` (enabled by default; set
`ENABLE_UI=false` to disable). It browses sources, flows and segments with native
local timestamps, and plays a flow with an embedded HLS player (`-10s`/`+10s`
jumps, a local wall-clock readout, and a "behind live" indicator). It only ever
issues `GET` requests. When the UI is enabled, a browser hitting the root `/` is
redirected to it, while API clients (JSON `Accept`) still get the root-paths
response. The inspector inherits the deployment's auth (it is not public), so it is
directly reachable when the gateway runs standalone or behind a browser-friendly
gate.

## Authentication

When `API_TOKEN` is set, every route except the liveness (`/`), readiness
(`/readiness`) and docs (`/docs`) endpoints requires a bearer token:

```
Authorization: Bearer <API_TOKEN>
```

`API_TOKEN` is **optional**. When it is set, the gateway enforces the bearer
token itself. When it is unset, the gateway does not enforce its own auth and
expects authentication to be handled by an upstream authenticating proxy / access
gate in front of it. To avoid an accidentally unprotected deployment, the gateway
logs a warning at startup when it runs with `NODE_ENV=production` and no
`API_TOKEN` set; make sure a gate is in front in that case.

### Which layer authenticates

- **Behind an access gate (e.g. on OSC): leave `API_TOKEN` unset.** The OSC ingress
  gate authenticates callers by validating a Service Access Token (SAT) on the
  `Authorization` header before the request reaches the gateway, so the gateway's
  own bearer check is redundant. Importantly, if `API_TOKEN` _is_ set in this
  setup, the gateway would reject SAT-carrying requests (the SAT value is not the
  `API_TOKEN`), so it must be left unset and the gate is the enforcing layer.
- **Standalone (no gate): set `API_TOKEN`** (or use another auth mode). Here the
  gateway's own bearer is the primary, enforcing layer.

## Scripts

| Command              | Description                    |
| -------------------- | ------------------------------ |
| `pnpm dev`           | Start in watch mode            |
| `pnpm start`         | Start the server               |
| `pnpm run migrate`   | Run one-off data migrations    |
| `pnpm test`          | Run the test suite (Vitest)    |
| `pnpm run lint`      | Lint with ESLint               |
| `pnpm run pretty`    | Check formatting with Prettier |
| `pnpm run typecheck` | Type-check with TypeScript     |

### Upgrading

After upgrading, run `pnpm run migrate` with the server's database environment.
It applies pending data migrations; rerunning is safe.

Migrations:

- Segment keys: fixes timerange matching for segments with `(` or `]` bounds.

## Additional Resources

[BBC TAMS REPO](https://github.com/bbc/tams/blob/main/api/TimeAddressableMediaStore.yaml)  
[BBC TAMS API DOCS](https://bbc.github.io/tams/main/index.html#/)

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md)

## License

This project is licensed under the MIT License, see [LICENSE](LICENSE).

# Support

Join our [community on Slack](http://slack.streamingtech.se) where you can post any questions regarding any of our open source projects. Eyevinn's consulting business can also offer you:

- Further development of this component
- Customization and integration of this component into your platform
- Support and maintenance agreement

Contact [sales@eyevinn.se](mailto:sales@eyevinn.se) if you are interested.

# About Eyevinn Technology

[Eyevinn Technology](https://www.eyevinntechnology.se) help companies in the TV, media, and entertainment sectors optimize costs and boost profitability through enhanced media solutions.
We are independent in a way that we are not commercially tied to any platform or technology vendor. As our way to innovate and push the industry forward, we develop proof-of-concepts and tools. We share things we have learn and code as open-source.

With Eyevinn Open Source Cloud we enable to build solutions and applications based on Open Web Services and avoid being locked in with a single web service vendor. Our open-source solutions offer full flexibility with a revenue share model that supports the creators.

Read our blogs and articles here:

- [Developer blogs](https://dev.to/video)
- [Medium](https://eyevinntechnology.medium.com)
- [OSC](https://www.liivo.ai/)
- [LinkedIn](https://www.linkedin.com/company/eyevinn/)

Want to know more about Eyevinn, contact us at info@eyevinn.se!
