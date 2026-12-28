import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ledger, scan, frame, validateRegistry, WSOL, markets } from '../lib/capwars-watch.mjs';
import { collect } from '../scripts/live.mjs';
test('backfill resumes after throttling without dropping rows past twelve or recounting', async () => {
  const items = Array.from({ length: 32 }, (_, i) => ({ signature: 'tx' + i }));
  const index = {},
    calls = [];
  let fail = true;
  async function rpc(method, [arg, opt]) {
    if (method === 'getSignaturesForAddress') {
      if (arg === 'empty') return [];
      return items
        .slice(
          opt.before ? items.findIndex((i) => i.signature === opt.before) + 1 : 0,
          opt.until ? items.findIndex((i) => i.signature === opt.until) : items.length,
        )
        .slice(0, opt.limit);
    }
    if (arg === 'tx15' && fail) {
      fail = false;
      throw Error('429');
    }
    calls.push(arg);
    return { meta: { err: 'failed' }, transaction: { signatures: [arg] } };
  }
  const run = () => scan(rpc, { curve: 'vault', wsol: 'empty' }, index, { limit: 20 });
  await assert.rejects(run(), /429/);
  await run();
  await run();
  assert.equal(index.caughtUp, true);
  assert.deepEqual(
    calls,
    items.map((i) => i.signature),
  );
  items.unshift({ signature: 'new' });
  await run();
  assert.equal(calls.length, 33);
});
test('late payments follow initial ownership and exile; principal is conserved', () => {
  const source = { kind: 'source', id: 'fr', ref: 'r', raw: '803', at: 10, slot: 1, phase: 'curve' };
  const history = [
    { at: new Date(1000).toISOString(), changes: [['A', null, 'us']] },
    { at: new Date(20000).toISOString(), changes: [['A', 'us', 'fr']] },
    { at: new Date(30000).toISOString(), changes: [['A', 'fr', 'us']] },
  ];
  const geo = { countries: [{ code: 'A', area: 10 }] },
    index = { events: { source } };
  assert.equal(ledger(index, history, geo).byFaction.fr.funded, 0);
  index.events['paid:r'] = { ...source, kind: 'paid', slot: 99, reserve: '603' };
  const output = ledger(index, history, geo);
  assert.equal(output.captures[1].budgetLamports, 603);
  assert.equal(output.byFaction.fr.available, 0);
  assert.equal(output.byFaction.fr.committed, 603);
  assert.equal(output.countries.A.ownerId, 'us');
});
test('no change at 50%, no token list means no network and no reset', async (t) => {
  const geo = { countries: [{ id: 1, code: 'A' }] };
  assert.equal(
    frame(
      { solve: () => ({ countryShares: [[], [0.5, 0.5]] }) },
      geo,
      { A: 'us' },
      { rows: [{ id: 'fr' }, { id: 'us' }] },
    ).record.changes.length,
    0,
  );
  const dir = await mkdtemp(join(tmpdir(), 'live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'config'));
  await writeFile(join(dir, 'config/live.json'), '{"version":1,"factions":[]}');
  assert.equal((await collect({ dir, rpc: () => assert.fail() })).waiting, true);
  assert.equal(JSON.parse(await readFile(join(dir, 'state/live/current.json'))).revision, 0);
  assert.throws(() => validateRegistry({ version: 1, factions: [{}] }));
});
test('curve uses live reserves and remaining mint supply, missing account fails the entire observation', async () => {
  const pool = Buffer.alloc(400),
    mint = Buffer.alloc(82);
  const addr = '1'.repeat(32);
  let n = 0n;
  for (const c of WSOL)
    n = n * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c));
  Buffer.from(n.toString(16).padStart(64, '0'), 'hex').copy(pool, 237);
  mint[44] = 6;
  mint[45] = 1;
  mint.writeBigUInt64LE(500000000n, 36);
  pool[18] = 6;
  pool[19] = 9;
  pool.writeBigUInt64LE(6000n, 37);
  pool.writeBigUInt64LE(8000n, 45);
  pool.writeBigUInt64LE(1000n, 53);
  pool.writeBigUInt64LE(2000n, 61);
  const account = (b, owner) => ({ data: [b.toString('base64'), 'base64'], owner });
  const value = [
    account(mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    account(pool, 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj'),
    null,
  ];
  const rpc = async (m) => (m === 'getBlockTime' ? 100 : { context: { slot: 123 }, value });
  const run = () => markets(rpc, { platform: addr, factions: [{ mint: addr, pool: 'pool', cp: 'cp' }] }, 100);
  assert.equal((await run()).rows[0].marketCap, 100);
  value[0] = null;
  await assert.rejects(run(), /account/);
});
test('opening pair keeps the first launch, excludes earlier wallet history and resumes',async()=>{
 const r=JSON.parse(await readFile(new URL('../config/live.json',import.meta.url)));
 if (!r.firstTradeSlot) return;
 assert.equal(validateRegistry(r),true);
 assert.throws(()=>validateRegistry({...r,factions:r.factions.filter(f=>f.id!=='ir')}));
 const index={}, seen=[];
 const rpc=async(method,[arg,opt])=>{
  if(method==='getSignaturesForAddress') return arg===r.curve||opt.until?[]:
    [{signature:'initial',slot:r.firstTradeSlot},{signature:'earlier',slot:r.firstTradeSlot-1}];
  seen.push(arg);
  return {meta:{err:true},transaction:{signatures:[arg]}};
 };
 await scan(rpc,r,index);await scan(rpc,r,index);
 assert.deepEqual(seen,['initial']);
 assert.equal(index.caughtUp,true);
});
test('a routed fee must be a direct child of the verified swap',async()=>{
 const {curveTrades}=await import('../lib/capwars-watch.mjs');
 const swap={programId:'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj',accounts:['vault'],stackHeight:2};
 const pay={programId:'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',stackHeight:3,parsed:{type:'transferChecked',info:{destination:'vault'}}};
 const read=(...instructions)=>curveTrades([{programId:'router'}],[{index:0,instructions}],'vault');
 assert.equal(read(swap,pay).length,1);
 for(const args of [[swap,pay,pay],[swap,{stackHeight:2},pay],[swap,{...pay,stackHeight:4}],[swap,{...pay,stackHeight:null}],[swap,pay,swap,pay]])assert.notEqual(read(...args).length,1);
});
