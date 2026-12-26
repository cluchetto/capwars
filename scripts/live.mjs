import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InfluenceEngine } from '../public/engine.js';
import {
  publicIndex,
  validateRegistry,
  rpcClient,
  mainnet,
  markets,
  quote,
  scan,
  frame,
  ledger,
  digest,
} from '../lib/capwars-watch.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
export async function collect({
  dir = root,
  rpc = rpcClient(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'),
  price = quote,
  now = Date.now(),
} = {}) {
  const read = async (name, empty) => {
    try {
      return JSON.parse(await readFile(resolve(dir, name), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT' && empty !== undefined) return empty;
      throw e;
    }
  };
  const write = async (name, data) => {
    const file = resolve(dir, 'state/live', name);
    await writeFile(file + '.tmp', JSON.stringify(data) + '\n');
    await rename(file + '.tmp', file);
  };
  const r = await read('config/live.json');
  const previous = await read('state/live/current.json', {});
  await mkdir(resolve(dir, 'state/live/history'), { recursive: true });
  if (!validateRegistry(r)) {
    if (previous.revision) throw Error('Live registry cannot be cleared');
    await write('current.json', {
      version: 1,
      status: 'awaiting-seven-mints',
      revision: 0,
      intervalSeconds: 300,
    });
    return { waiting: true };
  }
  await mainnet(rpc);
  if (previous.platform && previous.platform !== r.platform) throw Error('Platform changed');
  const geo = await read('public/data/countries.json');
  const grid = new Uint8Array(await readFile(resolve(dir, 'public/data/land.bin')));
  const active = r.factions.filter((f) => !f.inactive);
  const archive = await read('state/live/changes.json', []);
  const index = publicIndex(await read('state/live/index.json', {}),true);
  let snapshot, error, slow;
  try {
    snapshot = await markets(rpc, r, await price());
    const t = Date.parse(snapshot.at);
    if (t <= Date.parse(previous.at) || t < now - 900000 || t > now + 30000) throw Error('Stale observation');
  } catch {
    snapshot = null;
    error = 'Market snapshot unavailable. Retained previous ownership.';
  }
  try {
    await scan(rpc, r, index, { deadline: Date.now() + 100000, limit: 500 });
  } catch {
    index.caughtUp = false;
    slow = true;
  }
  let revision = previous.revision || 0;
  if (snapshot) {
    const engine = new InfluenceEngine(grid, geo.width, geo.height, geo.countries, active);
    const owners = Object.fromEntries(
      Object.entries(previous.countries || {}).map(([id, c]) => [id, c.ownerId]),
    );
    const { record } = frame(engine, geo, owners, snapshot);
    record.revision = ++revision;
    record.roster = active.map(({ id, mint, lat, lon }) => ({ id, mint, lat, lon }));
    record.previous = previous.head ?? null;
    record.hash = digest(record);
    if (record.changes.length) archive.push({ at: record.at, changes: record.changes });
    const part = Math.floor((revision - 1) / 288);
    const path = 'history/' + part + '.json';
    const page = await read('state/live/' + path, []);
    if (page.length !== (revision - 1) % 288) throw Error('History gap');
    page.push(record);
    await write(path, page);
    previous.head = record.hash;
  }
  const current = {
    version: 1,
    status: error ? 'stale' : index.caughtUp ? 'live' : 'indexing',
    revision,
    head: previous.head,
    platform: r.platform,
    registry: digest(r),
    at: snapshot?.at || previous.at || null,
    rows: snapshot?.rows || previous.rows || [],
    feesAt: index.at || null,
    ...ledger(index, archive, geo),
  };
  await write('changes.json', archive);
  await write('index.json', publicIndex(index));
  await write('current.json', current);
  return { revision, error, slow };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await collect();
    console.log(result);
    if (result.error || result.slow)
      console.log('::warning::Incomplete observation. Last good data retained. Check RPC availability.');
  } catch {
    console.error('Live collection failed. Check registry, RPC and history. No new state published.');
    process.exitCode = 1;
  }
}
