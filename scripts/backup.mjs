// Pull one frozen UTC checkpoint from Cloudflare. GitHub never decides ownership.
import {readFile,writeFile,rename} from 'node:fs/promises';
import {digest,ledger,frame,validateRegistry} from '../lib/capwars-watch.mjs';
import {InfluenceEngine} from '../public/engine.js';
import assert from 'node:assert/strict';
const dir=new URL('../state/live/',import.meta.url);
const read=async f=>JSON.parse(await readFile(new URL(f,dir)));
const write=async(f,obj)=>{
  const out=new URL(f,dir);
  await writeFile(new URL(f+'.tmp',dir),JSON.stringify(obj)+'\n');
  await rename(new URL(f+'.tmp',dir),out);
};
async function download(path){
  for(let n=0;n<4;n++){
    try{
      const res=await fetch('https://capwars.pages.dev/api/'+path,{redirect:'error',signal:AbortSignal.timeout(20000)});
      if(res.ok)return await res.json();
    }catch{}
    await new Promise(resolve=>setTimeout(resolve,2000*(n+1)));
  }
  throw Error('Cannot read '+path);
}
const old=await read('current.json');
const {current:c,index,changes}=await download('backup.json');
const geo=await read('../../public/data/countries.json'),r=await read('../../config/live.json');
assert.ok(validateRegistry(r));
assert.equal(c.platform,r.platform);
assert.equal(digest(r),c.registry);
assert.ok(Number.isSafeInteger(c.revision)&&c.revision>=old.revision&&c.revision-old.revision<=50000);
assert.ok(Date.parse(c.at)>=Date.parse(old.at)&&Date.parse(c.at)<Date.now()+30000);
const grid=new Uint8Array(await readFile(new URL('../../public/data/land.bin',dir)));
let owners=Object.fromEntries(Object.entries(old.countries).map(([k,v])=>[k,v.ownerId]));
let rev=old.revision,head=old.head,at=old.at,last=old.rows,rosterHash,engine;
const archive=await read('changes.json');
const writes=[];
while(rev<c.revision){
  const n=Math.floor(rev/288),name='history/'+n+'.json';
  const page=(await download(name)).slice(0,c.revision-288*n);
  assert.equal(page.length,Math.min(288,c.revision-288*n));
  if(rev%288)assert.equal(digest(page.slice(0,rev%288)),digest(await read(name)));
  for(const entry of page.slice(rev%288)){
    const {hash,...record}=entry;
    assert.equal(digest(record),hash);
    assert.equal(record.previous,head);
    assert.equal(record.revision,++rev);
    assert.ok(Date.parse(record.at)>Date.parse(at));
    const active=r.factions.filter(f=>!f.inactive);
    const roster=active.map(({id,mint,lat,lon})=>({id,mint,lat,lon}));
    assert.equal(digest(record.roster),digest(roster));
    assert.equal(record.rows.length,active.length);
    for(const [j,row] of record.rows.entries()){
      const f=active[j];
      assert.ok(row.id===f.id&&row.mint===f.mint&&[f.cp,f.pool].includes(row.pair));
      assert.ok([row.price,row.remainingSupply,row.marketCap].every(x=>Number.isFinite(x)&&x>0));
      assert.equal(row.price*row.remainingSupply,row.marketCap);
    }
    if(digest(roster)!==rosterHash){
      engine=new InfluenceEngine(grid,geo.width,geo.height,geo.countries,roster);
      rosterHash=digest(roster);
    }
    const result=frame(engine,geo,owners,record);
    assert.equal(digest(result.record.changes),digest(record.changes));
    owners=result.owners;head=hash;at=record.at;last=record.rows;
    if(record.changes.length)archive.push({at,changes:record.changes});
  }
  writes.push([name,page]);
}
assert.equal(head,c.head);
assert.equal(at,c.at);
assert.equal(digest(last),digest(c.rows));
assert.equal(digest(archive),digest(changes));
assert.equal(c.feesAt,index.at);
const prior=await read('index.json');
assert.ok(Date.parse(index.at)>=Date.parse(prior.at));
for(const [id,event] of Object.entries(prior.events))assert.deepEqual(index.events[id],event);
for(const [k,v] of Object.entries(ledger(index,archive,geo)))assert.deepEqual(c[k],v);
for(const item of writes)await write(...item);
await write('index.json',index);
await write('changes.json',archive);
await write('current.json',c);
console.log('Verified checkpoint',rev,at);
