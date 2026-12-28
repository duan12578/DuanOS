import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {onRequest,readProgress,verifyDot} from '../functions/api/maimemo/progress.ts';

const path='/api/maimemo/progress';
const url='https://duanos.pages.dev'+path;

describe('read-only Maimemo bridge',()=>{
  it('accepts a valid signature but rejects tampered or expired signatures',async()=>{
    const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
    const publicKey=await crypto.subtle.exportKey('jwk',keys.publicKey);
    const now=Date.now(), stamp=String(now);
    const signature=Buffer.from(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,new TextEncoder().encode('duanos-maimemo-v1\nGET\n'+path+'\n'+stamp))).toString('base64url');
    const request=new Request(url,{headers:{'X-Dot-Timestamp':stamp,'X-Dot-Signature':signature}});
    assert.equal(await verifyDot(request,publicKey,now),true);
    assert.equal(await verifyDot(request,publicKey,now+60_001),false);
    assert.equal(await verifyDot(new Request(url,{headers:{'X-Dot-Timestamp':stamp,'X-Dot-Signature':'a'.repeat(86)}}),publicKey,now),false);
  });
  it('rejects anonymous and write requests without touching upstream',async()=>{
    assert.equal((await onRequest({request:new Request(url),env:{} as never})).status,401);
    assert.equal((await onRequest({request:new Request(url,{method:'POST'}),env:{} as never})).status,405);
    assert.equal((await onRequest({request:new Request(url+'?x=1'),env:{} as never})).status,400);
  });
  it('returns only the documented progress fields and never the credential',async()=>{
    const fakeToken='local-test-key';
    const mock:typeof fetch=async(input,init)=>{
      assert.equal(input,'https://open.maimemo.com/open/api/v1/memo/study/get_study_progress');
      assert.equal(init?.method,'POST');
      assert.equal(new Request(input,init).redirect,'manual');
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+fakeToken);
      return new Response(JSON.stringify({progress:{finished:40,total:40,study_time:90000,extra:'private'},token:fakeToken}));
    };
    const res=await readProgress(fakeToken,mock);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    const data=await res.json() as any;
    assert.deepEqual(data.progress,{finished:40,total:40,study_time:90000});
    assert.ok(!JSON.stringify(data).includes(fakeToken));
  });
  it('accepts documented, wrapped and matching duplicate progress without leaking extras',async()=>{
    const progress={finished:0,total:20,study_time:1250};
    const wrapped={success:true,errors:[],data:{progress:{...progress,extra:'secret'}}};
    for(const payload of [{progress},wrapped,{...wrapped,progress}]){
      const res=await readProgress('secret',async()=>Response.json(payload));
      assert.equal(res.status,200);
      const data=await res.json() as any;
      assert.deepEqual(data.progress,progress);
      assert.ok(!JSON.stringify(data).includes('secret'));
    }
  });
  it('rejects conflicting copies, invalid counts and unconfirmed envelopes',async()=>{
    const progress={finished:1,total:2,study_time:3};
    const wrapped={success:true,errors:[],data:{progress}};
    const invalid:unknown[]=[{result:{progress}},{...wrapped,progress:null},
      {...wrapped,progress,data:{progress:null}},{...wrapped,success:false},
      {...wrapped,success:undefined},{...wrapped,errors:undefined},{...wrapped,errors:{}},
      {...wrapped,errors:[{code:'secret'}]},{...wrapped,error:'secret'}];
    for(const key of Object.keys(progress)){
      invalid.push({...wrapped,progress:{...progress,[key]:42}});
      for(const v of [undefined,null,-1,1.5,2**53,'1',false]){
        invalid.push({...wrapped,data:{progress:{...progress,[key]:v}}});
      }
    }
    for(const payload of invalid){
      const res=await readProgress('secret',async()=>Response.json(payload));
      assert.equal(res.status,502);
      const data=await res.json() as any;
      assert.ok(!('progress' in data));
      assert.ok(!JSON.stringify(data).includes('secret'));
    }
  });
  it('reports only allowlisted shape labels without inferring missing counts',async()=>{
    const payload={progress:{finished:0,total:null,private:'secret'},
      data:{progress:{finished:'secret',total:2,study_time:-1}},secret:'secret'};
    const res=await readProgress('secret',async()=>Response.json(payload));
    assert.equal(res.status,502);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    const data=await res.json() as any;
    assert.equal(data.error,'INVALID_UPSTREAM_RESPONSE');
    assert.deepEqual(data.shape.progress,{type:'object',finished:'uint',total:'null',study_time:'missing'});
    assert.deepEqual(data.shape.data_progress,{type:'object',finished:'string',total:'uint',study_time:'invalid_number'});
    assert.ok(!JSON.stringify(data).includes('secret'));
    assert.ok(!('progress' in data));
  });
  it('rejects HTTP 200 business failures even with valid progress',async()=>{
    const progress={finished:0,total:0,study_time:0};
    for(const failure of [{success:false},{errors:[{code:'secret'}]},{error:'secret'}]){
      const res=await readProgress('secret',async()=>Response.json({...failure,progress}));
      const data=await res.json() as any;
      assert.equal(res.status,502);
      assert.equal(data.error,'UPSTREAM_BUSINESS_ERROR');
      assert.ok(!JSON.stringify(data).includes('secret'));
    }
    assert.equal((await readProgress('secret',async()=>Response.json({success:true,progress}))).status,200);
  });
  it('fails closed on missing token, malformed response, upstream failure, and exception',async()=>{
    assert.equal((await readProgress('')).status,503);
    assert.equal((await readProgress('token',async()=>new Response('{}'))).status,502);
    const redirect=await readProgress('token',async()=>Response.redirect('https://example.org/',307));
    assert.equal(redirect.status,502);
    assert.deepEqual(await redirect.json(),{ok:false,error:'UPSTREAM_ERROR',upstream_status:307});
    const response=await readProgress('token',async()=>new Response('token',{status:401}));
    assert.equal(response.status,502);
    assert.deepEqual(await response.json(),{ok:false,error:'UPSTREAM_ERROR',upstream_status:401});
    assert.equal((await readProgress('token',async()=>{throw Error('token')})).status,502);
  });
});
