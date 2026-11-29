// postgres.js over an in-process PGlite (Postgres compiled to WASM), for tests and for `next dev`
// without a database server. Each postgres.js connection gets a Duplex stream that feeds the
// shared PGlite backend raw wire-protocol messages, so the app's queries, transactions and type
// parsing are postgres.js's own, exactly as against Railway Postgres.
//
// PGlite has one backend. Like @electric-sql/pglite-socket, messages from one connection run one
// write at a time, and while a connection holds an open transaction (or is between the messages of
// one extended-protocol query) only its own messages run. Concurrent transactions therefore
// serialise at BEGIN rather than at a lock, which is stricter than a real server: a race test here
// proves the reservation is one transaction, not that pg_advisory_xact_lock is what serialises it.
// The connections also share one session, so statements are unnamed (prepare: false): named ones
// from two connections would collide.

import { Duplex } from "node:stream";
import type { PGlite } from "@electric-sql/pglite";
import postgres, { type Sql } from "postgres";

const SYNC = 0x53; // 'S'
const QUERY = 0x51; // 'Q'
const TERMINATE = 0x58; // 'X'

interface Unit {
  conn: object;
  msgs: Buffer[];
  open: boolean; // ends inside an extended-protocol query (no Sync yet)
  push: (data: Uint8Array) => void;
}

// `open` may start PGlite lazily (getDb under next dev), so nothing loads it until the first query.
export function pgliteSql(open: PGlite | (() => Promise<PGlite>), options: postgres.Options<Record<string, postgres.PostgresType>> = {}): Sql {
  let pg!: PGlite;
  let ready: Promise<PGlite> | undefined;
  const queue: Unit[] = [];
  let owner: object | null = null; // the connection whose transaction is open
  let busy = false;

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        const i = owner ? queue.findIndex((u) => u.conn === owner) : queue.length ? 0 : -1;
        if (i < 0) break;
        const [u] = queue.splice(i, 1);
        await pg.runExclusive(async () => {
          for (const m of u.msgs) await pg.execProtocolRawStream(new Uint8Array(m), { onRawData: u.push });
        });
        owner = pg.isInTransaction() || u.open ? u.conn : null;
      }
    } finally {
      busy = false;
    }
  }

  async function release(conn: object) {
    queue.splice(0, queue.length, ...queue.filter((u) => u.conn !== conn));
    if (owner === conn) {
      owner = null;
      if (pg.isInTransaction()) await pg.runExclusive(() => pg.exec("ROLLBACK").then(() => undefined)).catch(() => undefined);
    }
    void pump();
  }

  const socket = async () => {
    ready ??= (typeof open === "function" ? open() : Promise.resolve(open)).then(async (p) => (await p.waitReady, p));
    pg = await ready;
    const conn = {};
    let buf = Buffer.alloc(0);
    let startup = true;
    let closed = false;
    const sock: Duplex = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        buf = Buffer.concat([buf, chunk]);
        const msgs: Buffer[] = [];
        let open = false;
        let terminate = false;
        for (;;) {
          const head = startup ? 4 : 5;
          if (buf.length < head) break;
          const len = startup ? buf.readInt32BE(0) : 1 + buf.readInt32BE(1);
          if (buf.length < len) break;
          const msg = buf.subarray(0, len);
          buf = buf.subarray(len);
          if (!startup && msg[0] === TERMINATE) terminate = true;
          else msgs.push(msg);
          open = !startup && msg[0] !== SYNC && msg[0] !== QUERY;
          startup = false;
        }
        if (msgs.length) queue.push({ conn, msgs, open, push: (d) => closed || sock.push(Buffer.from(d)) });
        void pump();
        if (terminate) end();
        cb();
      },
      final(cb) {
        end();
        cb();
      },
      destroy(err, cb) {
        void release(conn);
        closed = true;
        cb(err);
      },
    });
    function end() {
      if (closed) return;
      closed = true;
      void release(conn).then(() => sock.push(null));
    }
    return sock;
  };

  return postgres({ onnotice: () => undefined, ...options, socket, prepare: false, ssl: false, host: "pglite", port: 5432, username: "postgres", database: "postgres" });
}
