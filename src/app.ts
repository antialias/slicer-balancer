/** Wire the pieces; shared by index.ts and the tests. */
import type http from "node:http";
import type { Config } from "./config";
import { Dispatcher } from "./dispatcher";
import { Pool } from "./pool";
import { createServer } from "./server";
import { Store } from "./store";

export interface App {
  config: Config;
  store: Store;
  pool: Pool;
  dispatcher: Dispatcher;
  server: http.Server;
  /** Stop timers and the server; the store stays on disk (a restart re-attaches). */
  close(): Promise<void>;
}

export function buildApp(config: Config, opts: { pollHealth?: boolean } = {}): App {
  const store = new Store(config.dataDir);
  const pool = new Pool(config);
  const dispatcher = new Dispatcher(store, pool, config);
  const server = createServer(config, store, pool, dispatcher);
  if (opts.pollHealth !== false) pool.start();
  dispatcher.start();
  return {
    config,
    store,
    pool,
    dispatcher,
    server,
    async close() {
      pool.stop();
      dispatcher.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    },
  };
}
