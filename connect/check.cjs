const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const fake=()=>{
 global.fetch=async url=>{
 const symbol=url.split('/').pop().split('?')[0];
 const data=Array.from({length:500},(_,i)=>100+i/10+Math.sin(i));
 return {ok:true,json:async()=>({chart:{result:[{meta:{symbol,currency:'USD'},timestamp:data.map((_,i)=>1500000000+i*86400),indicators:{quote:[{open:data,high:data,low:data,close:data,volume:data}]}}]}})};
 };
};
const input=['initialize','tools/list','tools/call','tools/call','tools/call'].map((method,id)=>JSON.stringify({id,jsonrpc:'2.0',method,params:{name:id===4?'place_order':'noshtock_research',arguments:{symbol:id===3?'../':'ABC'}}})).join('\n');
const rows=execFileSync(process.execPath,['-e','('+fake+')();require("./server.cjs")'],{input,cwd:__dirname}).toString().trim().split('\n').map(JSON.parse);
assert(rows[0].result.capabilities.tools);
assert.equal(rows[1].result.tools.length,11);
assert(Number.isFinite(JSON.parse(rows[2].result.content[0].text).excessReturn));
assert(rows[3].result.isError);
assert(rows[4].error);
