/**
 * Test tool: a local TCP proxy that adds a fixed delay to every chunk in BOTH directions between a client and the local test MySQL, so
 * the suites can be run with cloud-like round-trip times without touching a cloud database.
 *
 *   node tests/perf/db-latency-proxy.mjs --listen=3499 --target=3399 --delay-ms=25      (25 ms each way = about 50 ms round trip)
 *   DB_PORT=3499 npx vitest run tests/integration/<file>            (DB_HOST stays 127.0.0.1)
 *
 * It only ever forwards to 127.0.0.1 on the given target port and refuses port 3307 (the user's other MySQL service). No data is stored.
 */
import net from 'node:net';

const arg = (name, d) => (process.argv.find((a) => a.startsWith(`--${name}=`)) ?? `--${name}=${d}`).split('=')[1];
const listen = Number(arg('listen', 3499));
const target = Number(arg('target', 3399));
const delay = Number(arg('delay-ms', 25));
if (target === 3307) {
  console.error('Refusing to forward to port 3307.');
  process.exit(1);
}
if (![listen, target].every((p) => Number.isInteger(p) && p > 1023 && p < 65536) || listen === target) {
  console.error('Invalid ports.');
  process.exit(1);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: '127.0.0.1', port: target });
  const pipe = (from, to) => {
    from.on('data', (chunk) => setTimeout(() => to.writable && to.write(chunk), delay)); // equal delays keep the order
    from.on('end', () => setTimeout(() => to.end(), delay));
    from.on('error', () => to.destroy());
    from.on('close', () => setTimeout(() => to.destroy(), delay + 5));
  };
  pipe(client, upstream);
  pipe(upstream, client);
});
server.listen(listen, '127.0.0.1', () => console.log(`latency proxy 127.0.0.1:${listen} -> 127.0.0.1:${target}, ${delay} ms each way`));
