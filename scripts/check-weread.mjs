import {readFile} from 'node:fs/promises';

export async function signedRequest(args,key){
  const [op,id]=args;
  const single=['highlights','reviews'].includes(op);
  if(single ? args.length!==2 || !/^[A-Za-z0-9_-]{1,128}$/.test(id)
    : args.length!==1 || !['shelf','weekly','index'].includes(op)) throw Error('invalid arguments');
  const target='/api/weread/read?op='+op+(single?'&bookId='+id:'');
  const stamp=String(Date.now());
  const bytes=new TextEncoder().encode('duanos-weread-v1\nGET\n'+target+'\n'+stamp);
  const sig=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,bytes);
  return new Request('https://duanos.pages.dev'+target,{redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{'User-Agent':'DuanOS-Roki/1.0','X-Dot-Timestamp':stamp,
      'X-Dot-Signature':Buffer.from(sig).toString('base64url')}});
}

if(import.meta.main){
  try {
    const file='/workspace/shared/integrations/maimemo/dot-p256.jwk';
    const key=await crypto.subtle.importKey('jwk',JSON.parse(await readFile(file,'utf8')),
      {name:'ECDSA',namedCurve:'P-256'},false,['sign']);
    const res=await fetch(await signedRequest(process.argv.slice(2),key));
    const data=await res.json();
    console.log(JSON.stringify({status:res.status,...(res.ok && data.source==='weread' && data.ok===true
      ? {result:data.result} : {error:'REQUEST_FAILED'})}));
    if(!res.ok) process.exitCode=1;
  } catch { console.error('WEREAD_CLIENT_FAILED'); process.exitCode=1; }
}
