import Logger from '../utils/Logger';
import api from './api';
import { initDatabases } from '../db/client';
import { loadConfig } from '../config';
import {
  startDeletionWorker,
  stopDeletionWorker
} from './utils/deletionWorker';
import {
  startAllocationGcWorker,
  stopAllocationGcWorker
} from './utils/allocationGcWorker';
import { startSegmentFeed, stopSegmentFeed } from './utils/segmentFeed';

const initServer = async () => {
  // Validate required environment up front and fail fast on misconfiguration.
  const config = loadConfig();

  await initDatabases();

  const server = api({
    title: 'TAMS-Gateway',
    corsOrigin: config.corsOrigin,
    logLevel: config.logLevel,
    apiToken: config.apiToken,
    enableUi: config.enableUi,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    connectionTimeoutMs: config.connectionTimeoutMs
  });

  // Start the background deletion worker. It claims pending Flow Delete Requests
  // (status `created`) and runs the per-batch delete + reclaim to completion, and
  // on startup resumes any non-terminal request left behind by a previous
  // process so a pod restart recovers. It takes a per-request owner lease, so it
  // is safe to run on several instances.
  startDeletionWorker();

  // Start the allocation garbage-collection worker. It sweeps for Media Objects
  // that were allocated (POST /flows/{id}/storage) but never registered as Flow
  // Segments and reclaims them once past the advertised min_object_timeout, so
  // allocated-but-unregistered objects do not leak (issue #127). It sweeps under
  // a single owner lease, so it is safe to run on several instances.
  startAllocationGcWorker();

  // Follow the segments changes feed so this instance's live edge and long-poll
  // waiters see segments any instance registers or deletes, which lets several
  // instances behind one address give the same answers as one (ADR-010). No-op
  // when SEGMENT_LIVE_CACHE=false.
  startSegmentFeed();

  // Close the server cleanly on termination so rolling deploys drain in-flight
  // requests instead of dropping them.
  const shutdown = async (signal: string) => {
    Logger.black(`Received ${signal}, shutting down`);
    try {
      stopDeletionWorker();
      stopAllocationGcWorker();
      stopSegmentFeed();
      await server.close();
      process.exit(0);
    } catch (err) {
      Logger.black(`Error during shutdown: ${err}`);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  server.listen({ port: config.port, host: '0.0.0.0' }, (err, address) => {
    if (err) {
      throw err;
    }
    Logger.black(`Server: ${address}`);
  });
};

export default initServer;
