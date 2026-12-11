import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { gateway } from './gateway.js';
import { Ledger } from './ledger.js';
import { seed } from './sample.js';

const file = resolve(process.env.STATION_DB ?? 'var/station.sqlite');
const port = Number(process.env.PORT ?? '3000');
await mkdir(dirname(file), { recursive: true });
const ledger = new Ledger(file);
if (process.env.STATION_DEMO === '1') seed(ledger);
const server = gateway(ledger, resolve('dist'));
server.listen(port, '127.0.0.1', () => {
  console.log('航空前置货站工作台 http://127.0.0.1:' + server.address().port);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => ledger.close()));
}
