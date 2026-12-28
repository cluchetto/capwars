// Public, read-only Solana observations. No wallet access or transaction submission.
import { createHash } from 'node:crypto';
export const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const RAY = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const CP = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const LOCK = 'LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE';
const CP_POOL_PDA = 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL';
const CURVE_FEE_PDA = '56XVRVAsgWv6ADaxzoNnbL38LMoWKM5WiSAhrAWUbd2p';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decode(s) {
  let n = 0n;
  for (const ch of s) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw Error('Invalid base58');
    n = n * 58n + BigInt(i);
  }
  const hex = n.toString(16);
  return Buffer.concat([
    Buffer.alloc(s.match(/^1*/)[0].length),
    n ? Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex') : Buffer.alloc(0),
  ]);
}
function address(data, i) {
  const buf = data.subarray(i, i + 32);
  if (buf.length !== 32) throw Error('Account truncated');
  return encode(buf);
}
function encode(buf) {
  let n = BigInt('0x' + buf.toString('hex')),
    s = '';
  while (n) {
    s = alphabet[Number(n % 58n)] + s;
    n /= 58n;
  }
  let zeros = 0;
  while (buf[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + s;
}
export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const ref = (sig) => createHash('sha256').update(decode(sig)).digest('hex');
const ensure = (v, why) => {
  if (!v) throw Error(why);
};
export function validateRegistry(r) {
  ensure(r.version === 1 && Array.isArray(r.factions), 'Registry');
  if (!r.factions.length) return false;
  const seen = new Set(),
    mints = new Set();
  const key = (v) => typeof v === 'string' && v.length <= 44 && decode(v).length === 32;
  for (const f of r.factions) {
    ensure(
      /^[a-z0-9-]{1,80}$/.test(f.id) &&
        ![...seen].includes(f.id) &&
        !mints.has(f.mint) &&
        [f.lat, f.lon].every(Number.isFinite) &&
        Math.abs(f.lat) <= 90 &&
        Math.abs(f.lon) <= 180 &&
        [f.mint, f.pool, f.cp].every(key),
      'Faction data',
    );
    seen.add(f.id);
    mints.add(f.mint);
  }
  ensure(
    [r.platform, r.curve, r.vault, r.wsol].every(key) &&
      (r.mode === 'wallet'
        ? r.program === null && key(r.reserveWsol) && r.reserveWsol !== r.wsol
        : key(r.program)) &&
      ['us', 'ir'].every((id) => seen.has(id)) &&
      r.factions.some((f) => !f.inactive),
    'Incomplete registry',
  );
  return true;
}
export function rpcClient(url, fetcher = fetch) {
  let id = 0;
  return async (method, params = []) => {
    for (let retry = 0; retry < 3; retry++) {
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 700 * 2 ** retry));
        continue;
      }
      ensure(res.ok, 'RPC unavailable');
      const body = await res.json();
      ensure(!body.error && 'result' in body, 'RPC error: ' + method);
      return body.result;
    }
    throw Error('RPC rate limited');
  };
}
export async function mainnet(rpc) {
  ensure(
    (await rpc('getGenesisHash')) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    'Mainnet required',
  );
}
function bytes(account, program) {
  ensure(account?.owner === program && account.data[1] === 'base64', 'Unexpected account owner');
  return Buffer.from(account.data[0], 'base64');
}
export async function markets(rpc, r, solPrice) {
  const active = r.factions.filter((f) => !f.inactive);
  const read = async (keys) => {
    const out = new Map();
    let slot = 0;
    for (let i = 0; i < keys.length; i += 90) {
      const part = keys.slice(i, i + 90);
      const v = await rpc('getMultipleAccounts', [part, { encoding: 'base64', commitment: 'finalized' }]);
      ensure(v.value.length === part.length && Number.isSafeInteger(v.context.slot), 'Incomplete snapshot');
      slot = Math.max(slot, v.context.slot);
      part.forEach((k, j) => out.set(k, v.value[j]));
    }
    return { out, slot };
  };
  const { out, slot } = await read(active.flatMap((f) => [f.mint, f.pool, f.cp]));
  const migrated = [],
    prepared = active.map((f) => {
      const mint = bytes(out.get(f.mint), TOKEN),
        pool = bytes(out.get(f.pool), RAY);
      ensure(
        mint[44] === 6 &&
          mint[45] === 1 &&
          pool[18] === 6 &&
          pool[19] === 9 &&
          address(pool, 173) === r.platform &&
          address(pool, 205) === f.mint &&
          address(pool, 237) === WSOL,
        'Wrong launch pool',
      );
      const supply = Number(mint.readBigUInt64LE(36)) / 1e6;
      if (pool[17] === 0) {
        const x = pool.readBigUInt64LE(37) - pool.readBigUInt64LE(53),
          y = pool.readBigUInt64LE(45) + pool.readBigUInt64LE(61);
        return { f, supply, sol: Number(y) / Number(x) / 1000, pair: f.pool };
      }
      const cp = bytes(out.get(f.cp), CP);
      const coins = [address(cp, 168), address(cp, 200)];
      ensure(coins.includes(WSOL) && coins.includes(f.mint), 'Unexpected CPMM');
      const accounts = [address(cp, 72), address(cp, 104)];
      migrated.push(...accounts);
      return { f, supply, cp, coins, accounts, pair: f.cp };
    });
  const v = await read(migrated);
  const atSlot = Math.max(slot, v.slot);
  const ts = await rpc('getBlockTime', [atSlot]);
  ensure(Number.isSafeInteger(ts) && ts > 0, 'Missing block time');
  const rows = prepared.map(({ f, supply, sol, cp, coins, accounts, pair }) => {
    if (cp) {
      const n = accounts.map((addr, i) => {
        const account = bytes(v.out.get(addr), TOKEN);
        ensure(address(account, 0) === coins[i] && address(account, 32) === CP_POOL_PDA, 'Wrong vault');
        return Number(
          account.readBigUInt64LE(64) -
            [341, 357, 397].reduce((a, p) => a + cp.readBigUInt64LE(p + 8 * i), 0n),
        );
      });
      ensure(
        n.every((x) => x > 0),
        'Empty pool',
      );
      sol = n[coins.indexOf(WSOL)] / n[coins.indexOf(f.mint)] / 1000;
    }
    const price = sol * solPrice,
      marketCap = price * supply;
    ensure(
      [marketCap, price, supply].every((n) => Number.isFinite(n) && n > 0),
      'Invalid price',
    );
    return { id: f.id, mint: f.mint, price, marketCap, remainingSupply: supply, pair };
  });
  return { at: new Date(ts * 1000).toISOString(), slot: atSlot, rows };
}
export async function quote(fetcher = fetch) {
  const res = await fetcher('https://api.dexscreener.com/tokens/v1/solana/' + WSOL, {
    signal: AbortSignal.timeout(12000),
  });
  ensure(res.ok, 'SOL quote unavailable');
  const pairs = await res.json();
  const prices = pairs
    .filter(
      (p) =>
        p.chainId === 'solana' &&
        p.baseToken?.address === WSOL &&
        p.liquidity?.usd >= 100000 &&
        Number(p.priceUsd) > 0,
    )
    .sort((a, b) => b.liquidity.usd - a.liquidity.usd)
    .slice(0, 5)
    .map((p) => Number(p.priceUsd))
    .sort((a, b) => a - b);
  ensure(prices.length > 0, 'SOL price unavailable');
  return prices[Math.floor(prices.length / 2)];
}
export function frame(engine, geo, previous, snapshot) {
  const { at, slot, rows } = snapshot;
  const solved = engine.solve(rows.map((q) => q.marketCap));
  const owners = { ...previous },
    changes = [];
  for (const c of geo.countries) {
    const win = solved.countryShares[c.id].findIndex((x) => x > 0.5);
    const next = win < 0 ? owners[c.code] || null : rows[win].id;
    if (next && next !== owners[c.code]) changes.push([c.code, owners[c.code] || null, next]);
    owners[c.code] = next;
  }
  return { owners, record: { at, slot, rows, changes } };
}
function tokenDelta(tx, key, owner) {
  const i = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === key);
  const read = (rows) => rows?.find((b) => b.accountIndex === i);
  const pre = read(tx.meta.preTokenBalances),
    post = read(tx.meta.postTokenBalances);
  if (i < 0 || !post || [pre, post].filter(Boolean).some((b) => b.owner !== owner || b.mint !== WSOL))
    return 0n;
  return BigInt(post.uiTokenAmount.amount) - BigInt(pre?.uiTokenAmount.amount ?? 0);
}
// A source predating the change retains its original split, even if collected later.
export function directOnCurve(r,phase,slot) {
  return phase==='curve' && Number.isSafeInteger(r.hybridFromSlot) &&
    r.hybridFromSlot>0 && Number.isSafeInteger(slot) && slot>=r.hybridFromSlot;
}
export function feeParts(raw,direct=false) {
  const n=BigInt(raw);
  // Creator fees already accrue outside the platform vault on hybrid curves.
  const owner=direct ? n*3437n/24062n : n/8n;
  const creator=direct ? 0n : owner;
  return {reserve:String(n-owner-creator),creator:String(creator),owner:String(owner)};
}
// A routed swap is attributable only when the fee transfer is a direct
// child of one Raydium call. Never infer the pool from the router itself.
export function curveTrades(instructions, groups, vault) {
  const match=ix=>String(ix.programId)===RAY && ix.accounts?.some(k=>String(k)===String(vault));
  const hits=[];
  for(const [i,ix] of instructions.entries()){
    if(match(ix)) hits.push({ix,i});
    const inner=groups.find(g=>g.index===i)?.instructions || [];
    for(const [at,swap] of inner.entries()){
      if(!match(swap)) continue;
      const h=swap.stackHeight;
      if(!Number.isInteger(h)||h<2) return [];
      let count=0;
      for(const child of inner.slice(at+1)){
        if(!Number.isInteger(child.stackHeight))return [];
        if(child.stackHeight<=h)break;
        if(child.stackHeight===h+1 && String(child.programId)===TOKEN &&
          ['transfer','transferChecked'].includes(child.parsed?.type) &&
          child.parsed.info.destination===String(vault)) count++;
      }
      if(count!==1)return [];
      hits.push({ix:swap,i});
    }
  }
  return hits;
}
export function observeFee(tx, r) {
  if (!tx?.meta || tx.meta.err) return [];
  const signature = tx.transaction.signatures[0],
    slot = tx.slot,
    at = tx.blockTime;
  const instructions = tx.transaction.message.instructions,
    groups = tx.meta.innerInstructions || [];
  const transfers = (i) =>
    groups
      .find((g) => g.index === i)
      ?.instructions.filter(
        (x) => x.programId === TOKEN && ['transfer', 'transferChecked'].includes(x.parsed?.type),
      )
      .map((x) => x.parsed.info) || [];
  const amount = (x) => BigInt(x.amount ?? x.tokenAmount?.amount ?? 0);
  const src = (f, raw, phase) => [
    { kind: 'source', id: f.id, signature, slot, at, phase, ...(directOnCurve(r,phase,slot)?{directCreator:true}:{}), raw: String(raw), ref: ref(signature) },
  ];
  const credit = tokenDelta(tx, r.curve, CURVE_FEE_PDA);
  if (credit > 0n) {
    const hits = curveTrades(instructions, groups, r.curve);
    if (hits.length !== 1) return [{ kind: 'unknown', signature, slot, raw: String(credit) }];
    const { ix, i } = hits[0],
      f = r.factions.find((f) => f.pool === ix.accounts[4]);
    const deposits = transfers(i).filter((x) => x.destination === r.curve);
    if (
      f &&
      ix.accounts[3] === r.platform &&
      ['faea0d7bd59c13ec', '18d3742869039938', '9527de9bd37c981a', '5fc8472208090ba6'].includes(
        decode(ix.data).subarray(0, 8).toString('hex'),
      ) &&
      deposits.length === 1 &&
      amount(deposits[0]) === credit
    )
      return src(f, credit, 'curve');
    return [{ kind: 'unknown', signature, slot, raw: String(credit) }];
  }
  const delta = tokenDelta(tx, r.wsol, r.vault);
  if (r.mode === 'wallet') {
    // A public memo is only a reference. Check the signer and actual WSOL movements.
    const msg = tx.transaction.message;
    if (!msg.accountKeys.some((k) => k.pubkey === r.vault && k.signer === true)) return [];
    if (delta > 0n) {
      for (const [i, ix] of instructions.entries()) {
        if (!ix.data || !ix.accounts?.includes(r.wsol) || ![RAY, CP, LOCK].includes(ix.programId)) continue;
        const code = decode(ix.data).subarray(0, 8).toString('hex');
        const got = transfers(i).filter((x) => x.destination === r.wsol);
        if (got.length !== 1 || amount(got[0]) !== delta) continue;
        if (
          ix.programId === RAY &&
          code === '75f1c6a8f8da501d' &&
          ix.accounts[2] === r.platform &&
          got[0].source === r.curve
        )
          return [{ kind: 'sweep', signature, slot, at, raw: String(delta) }];
        if (got[0].authority !== CP_POOL_PDA) continue;
        const pool = r.factions.find((f) => ix.accounts.includes(f.cp));
        if (
          pool &&
          ((ix.programId === CP && code === '1416567bc61cdb84') ||
            (ix.programId === LOCK && code === '081e33c7d1b8f785'))
        )
          return src(pool, delta, 'cpmm');
      }
      return [];
    }
    const memos = instructions.filter((x) => x.programId === 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    if (delta >= 0n || memos.length !== 1 || typeof memos[0].parsed !== 'string') return [];
    const direct=memos[0].parsed.startsWith('CW2:');
    if(direct && !directOnCurve(r,'curve',slot))return [];
    const match = /^CW[12]:([1-9A-HJ-NP-Za-km-z]{32,44}):(.{1,360})$/.exec(memos[0].parsed);
    if (!match) return [];
    const f = r.factions.find((x) => x.mint === match[1]);
    const rows = match[2].split(',');
    if (!f || rows.length > 4) return [];
    const payments = [];
    let total = 0n,
      reserved = 0n,
      creator = 0n;
    for (const entry of rows) {
      if (!/^[a-f0-9]{64}:[1-9][0-9]{0,19}$/.test(entry)) return [];
      const [ref, raw] = entry.split(':'),
        n = BigInt(raw),
        parts=feeParts(n,direct),
        share=BigInt(parts.creator),
        reserve=BigInt(parts.reserve);
      if (n<8n || payments.some((p) => p.ref === ref)) return [];
      payments.push({ kind: 'paid', signature, id: f.id, slot, at, ref, raw, reserve: String(reserve) });
      total += n;
      reserved += reserve;
      creator += share;
    }
    const sent = instructions
      .filter((x) => x.programId === TOKEN && x.parsed?.type === 'transferChecked')
      .map((x) => x.parsed.info)
      .filter((x) => x.authority === r.vault && x.source === r.wsol && x.mint === WSOL);
    const received = sent.filter((x) => x.destination === r.reserveWsol);
    if (
      received.length !== 1 ||
      amount(received[0]) !== reserved ||
      sent.reduce((sum, x) => sum + amount(x), 0n) !== -delta ||
      (-delta !== total && -delta !== total - creator)
    )
      return [];
    return payments;
  }

  const payments = [];
  for (const [i, ix] of instructions.entries()) {
    if (ix.programId !== r.program || ix.accounts?.[4] !== r.vault || ix.accounts[1] !== r.platform) continue;
    const data = decode(ix.data);
    if (data[0] === 1 && delta > 0n && ix.accounts.includes(r.curve)) {
      const n = transfers(i)
        .filter((x) => x.destination === r.wsol && x.source === r.curve)
        .reduce((a, x) => a + amount(x), 0n);
      if (n === delta) return [{ kind: 'sweep', signature, slot, at, raw: String(n) }];
    }
    if ([2, 3].includes(data[0]) && delta > 0n) {
      const f = r.factions.find((f) => ix.accounts.includes(f.cp));
      const inner = groups.find((g) => g.index === i)?.instructions || [];
      const n = transfers(i)
        .filter((x) => x.destination === r.wsol && x.authority === CP_POOL_PDA)
        .reduce((a, x) => a + amount(x), 0n);
      if (
        f &&
        inner.some((x) => [CP, LOCK].includes(x.programId) && x.accounts?.includes(f.cp)) &&
        n === delta
      )
        return src(f, n, 'cpmm');
    }
    if (data.length !== 41 || data[0] !== 0 || ix.accounts[8] !== WSOL || ix.accounts[9] !== r.wsol) continue;
    const f = r.factions.find((f) => f.pool === ix.accounts[5] && f.mint === ix.accounts[6]);
    const n = data.readBigUInt64LE(1),
      reserve = n - 2n * (n / 8n);
    const got = transfers(i).filter(
      (x) => x.source === r.wsol && x.destination === ix.accounts[11] && x.authority === r.vault,
    );
    if (f && got.length === 1 && amount(got[0]) === reserve)
      payments.push({
        kind: 'paid',
        signature,
        id: f.id,
        slot,
        at,
        ref: data.subarray(9).toString('hex'),
        raw: String(n),
        reserve: String(reserve),
      });
  }
  return payments.reduce((sum, p) => sum + BigInt(p.raw), 0n) === -delta ? payments : [];
}

// Advance only past processed finalized signatures. Interrupted pages resume at
// the last successful item. New trades are picked up after the cursor catches up.
export async function scan(rpc, r, index, { limit = 300, deadline = Infinity, persist = () => {} } = {}) {
  index.events ??= {};
  index.cursors ??= {};
  for (const target of [r.wsol, r.curve]) {
    const c = (index.cursors[target] ??= {});
    let remaining = limit;
    while (remaining > 0 && Date.now() < deadline) {
      const page = await rpc('getSignaturesForAddress', [
        target,
        {
          commitment: 'finalized',
          limit: Math.min(remaining, 500),
          ...(c.before ? { before: c.before } : {}),
          ...(c.head ? { until: c.head } : {}),
        },
      ]);
      if (!page.length) {
        c.head = c.top || c.head;
        delete c.top;
        delete c.before;
        break;
      }
      c.top ??= page[0].signature;
      for (const row of page) {
        if (Date.now() >= deadline) break;
        // The fee wallet can have unrelated transactions predating the first launch.
        if (r.firstTradeSlot && Number.isSafeInteger(row.slot) && row.slot < r.firstTradeSlot) {
          c.head = c.top;
          delete c.top;
          delete c.before;
          remaining = 0;
          break;
        }
        if (!row.err) {
          const tx = await rpc('getTransaction', [
            row.signature,
            { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 1 },
          ]);
          ensure(tx?.meta && tx.transaction.signatures[0] === row.signature, 'Missing transaction');
          for (const e of observeFee(tx, r)) index.events[e.kind + ':' + (e.ref || ref(e.signature))] = e;
        }
        c.before = row.signature;
        remaining--;
        if (remaining % 50 === 0) await persist(index);
      }
    }
  }
  index.at = new Date().toISOString();
  index.caughtUp = Object.values(index.cursors).every((c) => !c.before);
  await persist(index);
  return index;
}

function allocate(amount, rows) {
  if (!rows.length) return [];
  const total = rows.reduce((s, r) => s + BigInt(r.area), 0n);
  if (total <= 0n) throw Error('Superficie invalide');
  const list = rows.map((r) => ({
    id: r.id,
    amount: Number((BigInt(amount) * BigInt(r.area)) / total),
    remainder: (BigInt(amount) * BigInt(r.area)) % total,
  }));
  let rest = amount - list.reduce((s, r) => s + r.amount, 0);
  list.sort((a, b) =>
    a.remainder === b.remainder ? a.id.localeCompare(b.id) : a.remainder > b.remainder ? -1 : 1,
  );
  for (let i = 0; i < rest; i++) list[i].amount++;
  return list.map(({ id, amount }) => ({ id, amount }));
}

// Replay the ownership changes and verified receipts by source date. Late
// payouts always go to the right historical owner or its first captor.
export function ledger(index, history, geo) {
  const entries = Object.values(index.events || {}),
    byFaction = {},
    countries = {},
    captures = [];
  for (const c of geo.countries)
    countries[c.code] = { ownerId: null, area: Math.max(1, Math.round(c.area)), reserve: 0 };
  const faction = (id) =>
    (byFaction[id] ??= { earned: 0, collected: 0, funded: 0, available: 0, protected: 0, committed: 0 });
  const timeline = history.map((h) => ({ t: Date.parse(h.at), changes: h.changes }));
  const sweeps = entries.filter((e) => e.kind === 'sweep').sort((a, b) => a.slot - b.slot);
  const latest = sweeps.at(-1)?.slot ?? -1;
  let ambiguous = 0;
  for (const e of entries) {
    if (e.kind === 'unknown') ambiguous++;
    if (e.kind !== 'source') continue;
    const f = faction(e.id),
      n = BigInt(e.raw),
      amount = Number(feeParts(n,e.phase==='curve' && e.directCreator===true).reserve);
    if (!Number.isSafeInteger(amount)) throw Error('Overflow');
    f.earned += amount;
    const p = index.events['paid:' + e.ref];
    const paid = p && p.raw === e.raw && p.id === e.id && p.slot >= e.slot && Number(p.reserve) === amount;
    if (e.phase === 'cpmm' || e.slot < latest || paid) f.collected += amount;
    if (paid && e.at) {
      f.funded += amount;
      timeline.push({ id: e.id, amount, t: e.at * 1000 });
    }
  }
  const credit = (id, n) => {
    const f = faction(id);
    const land = Object.keys(countries)
      .filter((k) => countries[k].ownerId === id)
      .map((k) => ({ id: k, area: countries[k].area }));
    if (!land.length) {
      f.protected += n;
      return;
    }
    for (const a of allocate(n, land)) countries[a.id].reserve += a.amount;
  };
  for (const event of timeline.sort((a, b) => a.t - b.t)) {
    if (!event.changes) {
      credit(event.id, event.amount);
      continue;
    }
    const returned = new Set();
    for (const [code, prior, next] of event.changes) {
      const c = countries[code];
      ensure(c && c.ownerId === prior, 'Ownership gap');
      if (prior) {
        captures.push({
          country: code,
          previous: prior,
          winner: next,
          at: new Date(event.t).toISOString(),
          budgetLamports: c.reserve,
        });
        faction(prior).committed += c.reserve;
      }
      c.ownerId = next;
      c.reserve = 0;
      returned.add(next);
    }
    for (const id of returned) {
      const f = faction(id);
      if (f.protected) {
        const n = f.protected;
        f.protected = 0;
        credit(id, n);
      }
    }
  }
  for (const c of Object.values(countries)) if (c.ownerId) faction(c.ownerId).available += c.reserve;
  for (const f of Object.values(byFaction))
    ensure(
      f.available + f.committed + f.protected === f.funded &&
        f.funded <= f.collected &&
        f.collected <= f.earned,
      'Accounting mismatch',
    );
  return { byFaction, countries, captures, ambiguous, unit: 'lamports', caughtUp: index.caughtUp === true };
}

// Keep the public journal compact. Source references are already indexed by digest.
// Only the two pagination cursors need reversible 64-byte signatures.
export function publicIndex(index, restore = false) {
  const cursors = {};
  for (const [target, fields] of Object.entries(index.cursors || {})) {
    cursors[target] = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v) cursors[target][k] = restore ? encode(Buffer.from(v, 'hex')) : decode(v).toString('hex');
    }
  }
  const events = {};
  for (const { signature, ...e } of Object.values(index.events || {})) {
    e.ref ??= ref(signature);
    events[e.kind + ':' + e.ref] = e;
  }
  return { ...index, cursors, events };
}
