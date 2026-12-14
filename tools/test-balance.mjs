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
console.log('balance endpoint OK');
