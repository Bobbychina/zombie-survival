import {handle} from './cf-worker.js';
import assert from 'node:assert/strict';
const data=[];
const env={VS_BALANCE:{writeDataPoint:p=>data.push(p)}};
const row=['vs1','a'.repeat(24),'campaign','minute',1,...Array(20).fill(1)];
async function check(body,code,origin='https://bobbycn.cc',bindings=env){
 const response=await handle(new Request('https://test.invalid/api/vs-balance',{method:'POST',
 headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)}),bindings);
 assert.equal(response.status,code);
 if(code===204)assert.equal(response.headers.get('access-control-allow-origin'),origin);
}
await check(row,204);
await check(row,403,'https://untrusted.invalid');
await check([...row,'extra'],400);
await check(row.with(5,-1),400);
await check(row.with(1,'name'),400);
await check(row.with(3,'unknown'),400);
await check(row.with(6,'x'.repeat(800)),413);
await check(row,503,undefined,{});
assert.deepEqual(data,[{indexes:[row[1]],blobs:['vs1','campaign','minute','1'],doubles:row.slice(5)}]);
const zeros=n=>Array(n).fill(0);
const vectors=[[1,1,0,0],[1,1,0,0,0],zeros(12),zeros(16),zeros(20),zeros(20),
  zeros(10),zeros(7),[10000,120,9000,9500,12,60000],zeros(7),zeros(20)];
const v2=[...row.with(0,'vs2'),vectors];
await check(v2,204);
assert.equal(data[1].blobs.length,15);
assert.deepEqual(data[1].doubles,row.slice(5));
await check(v2.slice(0,25),400);
await check(v2.with(25,vectors.with(1,[1,1,0,0,'name'])),400);
await check(v2.with(25,vectors.with(2,zeros(13))),400);
await check(v2.with(25,vectors.with(5,zeros(20).with(0,1))),400);
await check(v2.with(25,vectors.with(9,[1,1,2,4,0,0,0])),400);
await check(v2.with(25,vectors.with(0,[1,17,0,0])),400);
await check(v2.with(25,'x'.repeat(2100)),413);
assert.equal(data.length,2);
console.log('balance v1/v2 endpoint OK');
