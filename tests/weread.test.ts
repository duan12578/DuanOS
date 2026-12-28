import {it} from 'node:test';
import assert from 'node:assert/strict';
import {handle,onRequest} from '../functions/api/weread/read.ts';
import {signedRequest} from '../scripts/check-weread.mjs';

const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
const pub=await crypto.subtle.exportKey('jwk',keys.publicKey);
const ctx=(request:Request)=>({request,env:{WEREAD_API_KEY:'wrk-fixture'} as never});
const sign=(...args:string[]):Promise<Request>=>signedRequest(args,keys.privateKey);
const target='https://duanos.pages.dev/api/weread/read?op=';
it('rejects unsigned, changed operation, changed book, extra parameters and writes',async()=>{
  const req=await sign('reviews','123');
  for(const [suffix,status] of [['reviews&bookId=124',401],['highlights&bookId=123',401],
    ['reviews&bookId=123&url=x',400],['write',400],['index&op=index',400]] as const){
    assert.equal((await handle(ctx(new Request(target+suffix,{headers:req.headers})),fetch,pub)).status,status);
  }
  assert.equal((await onRequest(ctx(new Request(target+'shelf')))).status,401);
  assert.equal((await onRequest(ctx(new Request(target+'shelf',{method:'POST'})))).status,405);
  await assert.rejects(sign('reviews','123&x=y'));
});
const cases:[string[],object,object,object][]=[
  [['shelf'],{api_name:'/shelf/sync'},{books:[],albums:[{}]},{books:0,albums:1,mp:0,total:1,sample:[]}],
  [['weekly'],{api_name:'/readdata/detail',mode:'weekly',baseTime:0},{totalReadTime:61},{mode:'weekly',totalSeconds:61}],
  [['index'],{api_name:'/user/notebooks',count:5},{totalBookCount:1,totalNoteCount:6,hasMore:0,
    books:[{bookId:'123',book:{title:'A'},noteCount:1,reviewCount:2,bookmarkCount:3}]},
    {totalBooks:1,totalNotes:6,hasMore:false,books:[{bookId:'123',title:'A',highlights:1,reviews:2,bookmarks:3}]}],
  [['highlights','123'],{api_name:'/book/bookmarklist',bookId:'123'},
    {updated:[{bookId:'123',markText:'A',createTime:1}]},{count:1,highlights:[{text:'A',created:1}]}],
  [['reviews','123'],{api_name:'/review/list/mine',bookid:'123',count:5},
    {reviews:[{review:{content:'B',createTime:2}}],totalCount:1,hasMore:0},
    {count:1,hasMore:false,reviews:[{text:'B',created:2}]}]
];
for(const [args,params,data,result] of cases) it('signed client '+args[0],async()=>{
  const res=await handle(ctx(await sign(...args)),async(url,init)=>{
    assert.equal(url,'https://i.weread.qq.com/api/agent/gateway');
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.method,'POST');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer wrk-fixture');
    assert.deepEqual(JSON.parse(String(init?.body)),{...params,skill_version:'1.0.7'});
    return Response.json({...data,errcode:0,extra:'private'});
  },pub);
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.deepEqual(await res.json(),{ok:true,source:'weread',result});
});
it('fails closed without leaking private errors',async()=>{
  const request=await sign('weekly');
  for(const response of [Response.redirect('https://example.org',307),new Response('private'),
    Response.json({errcode:2,errmsg:'private',totalReadTime:1}),Response.json({totalReadTime:-1}),
    Response.json({totalReadTime:'1'}),Response.json({})]){
    const res=await handle(ctx(request),async()=>response,pub);
    assert.equal(res.status,502);
    assert.doesNotMatch(await res.text(),/private|wrk-fixture/);
  }
});
it('trims surrounding whitespace and rejects invalid keys before fetching',async()=>{
  const request=await sign('weekly');
  let calls=0;
  const run=(value:string)=>handle({request,env:{WEREAD_API_KEY:value} as never},async(_,init)=>{
    calls++;
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer wrk-fixture');
    return Response.json({totalReadTime:0});
  },pub);
  assert.equal((await run(' \twrk-fixture\r\n')).status,200);
  for(const v of ['  ','wrk-','bad-prefix','wrk-a b','wrk-a\nb']){
    assert.equal((await run(v)).status,503);
  }
  assert.equal(calls,1);
});
it('counts only a nonempty mp object and limits the shelf sample to five IDs and titles',async()=>{
  const request=await sign('shelf');
  const books=Array.from({length:7},(_,i)=>({bookId:String(i),title:'Book '+i,author:'private'}));
  const run=(mp:unknown)=>handle(ctx(request),async()=>Response.json({books,albums:[{}],mp,bookCount:99}),pub);
  for(const [mp,n] of [[undefined,0],[null,0],[{},0],[{name:'private'},1]] as const){
    const res=await run(mp);
    assert.equal(res.status,200);
    assert.deepEqual((await res.json() as any).result,{books:7,albums:1,mp:n,total:8+n,
      sample:books.slice(0,5).map(({bookId,title})=>({bookId,title}))});
  }
  for(const mp of [[],1,'bad']) assert.equal((await run(mp)).status,502);
});
