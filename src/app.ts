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
  const { server, terminateClients } = createServer(config, store, pool, dispatcher);
  if (opts.pollHealth !== false) pool.start();
  let closing: Promise<void> | null = null;
  dispatcher.start();
  return {
    config,
    store,
    pool,
    dispatcher,
    server,
    async close() {
      if (closing) return closing;
      closing = (async () => {
        pool.stop();
        dispatcher.stop(); // aborts every attempt, closing the dispatcher's own worker sockets
        terminateClients(); // callers' event sockets: server.close() would wait on them forever
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        store.close();
      })();
      return closing;
    },
  };
}
