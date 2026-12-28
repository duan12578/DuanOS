import type {PagesContext} from '../../_lib/types.ts';
import {json} from '../../_lib/security.ts';
import {verifySignedGet} from '../../_lib/dot-signature.ts';

const path='/api/weread/read';
const gateway='https://i.weread.qq.com/api/agent/gateway';
const idPattern=/^[A-Za-z0-9_-]{1,128}$/;

function params(query:string) {
  switch(query){
    case '?op=shelf': return {api_name:'/shelf/sync'};
    case '?op=weekly': return {api_name:'/readdata/detail',mode:'weekly',baseTime:0};
    case '?op=index': return {api_name:'/user/notebooks',count:5};
  }
  const match=/^\?op=(highlights|reviews)&bookId=([A-Za-z0-9_-]{1,128})$/.exec(query);
  if(!match) return;
  return match[1]==='highlights'
    ? {api_name:'/book/bookmarklist',bookId:match[2]}
    : {api_name:'/review/list/mine',bookid:match[2],count:5};
}

function requireValid(ok:unknown): asserts ok {
  if(!ok) throw Error('invalid');
}
function obj(v:unknown){
  requireValid(v && typeof v==='object' && !Array.isArray(v));
  return v as Record<string,unknown>;
}
function list(v:unknown):unknown[]{ requireValid(Array.isArray(v)); return v; }
function uint(v:unknown){
  requireValid(typeof v==='number' && Number.isSafeInteger(v) && v>=0);
  return v;
}
function str(v:unknown,max=4096){
  requireValid(typeof v==='string' && v.trim() && v.length<=max);
  return v;
}
function id(v:unknown){ const value=str(v,128); requireValid(idPattern.test(value)); return value; }
function more(v:unknown){ requireValid(v===0 || v===1); return v===1; }

function project(p:NonNullable<ReturnType<typeof params>>,d:Record<string,unknown>){
  switch(p.api_name){
    case '/shelf/sync': {
      const rows=list(d.books), books=rows.length, albums=list(d.albums).length;
      const mp=d.mp!=null && Object.keys(obj(d.mp)).length>0 ? 1 : 0;
      const sample=rows.slice(0,5).map(item=>{
        const book=obj(item);
        return {bookId:id(book.bookId),title:str(book.title,512)};
      });
      return {books,albums,mp,total:books+albums+mp,sample};
    }
    case '/readdata/detail':
      return {mode:'weekly',totalSeconds:uint(d.totalReadTime),
        ...(d.readDays===undefined?{}:{readDays:uint(d.readDays)})};
    case '/user/notebooks':
      return {totalBooks:uint(d.totalBookCount),totalNotes:uint(d.totalNoteCount),hasMore:more(d.hasMore),
        books:list(d.books).slice(0,5).map(item=>{
          const b=obj(item);
          return {bookId:id(b.bookId),title:str(obj(b.book).title,512),
            highlights:uint(b.noteCount),reviews:uint(b.reviewCount),bookmarks:uint(b.bookmarkCount)};
        })};
    case '/book/bookmarklist': {
      const rows=list(d.updated);
      return {count:rows.length,highlights:rows.slice(0,5).map(item=>{
        const h=obj(item);
        requireValid(id(h.bookId)===p.bookId);
        return {text:str(h.markText),created:uint(h.createTime)};
      })};
    }
    case '/review/list/mine':
      return {count:uint(d.totalCount),hasMore:more(d.hasMore),reviews:list(d.reviews).slice(0,5).map(item=>{
        const r=obj(obj(item).review);
        if(r.bookId!==undefined) requireValid(id(r.bookId)===p.bookid);
        return {text:str(r.content),created:uint(r.createTime)};
      })};
    default: throw Error('invalid');
  }
}

export async function handle({request,env}:PagesContext,fetcher:typeof fetch=fetch,key?:JsonWebKey){
  const url=new URL(request.url);
  const p=params(url.search);
  if(request.method!=='GET') return json({ok:false,error:'METHOD_NOT_ALLOWED'},405);
  if(url.pathname!==path || !p) return json({ok:false,error:'INVALID_REQUEST'},400);
  if(!await verifySignedGet(request,'duanos-weread-v1',path+url.search,key))
    return json({ok:false,error:'UNAUTHORIZED'},401);
  const token=env.WEREAD_API_KEY?.trim();
  if(!token || !/^wrk-[!-~]+$/.test(token)) return json({ok:false,error:'NOT_CONFIGURED'},503);
  try {
    const response=await fetcher(gateway,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(12000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({...p,skill_version:'1.0.7'})});
    if(!response.ok) return json({ok:false,error:'UPSTREAM_ERROR',status:response.status},502);
    const d=obj(await response.json());
    if(d.errcode!==undefined && d.errcode!==0) return json({ok:false,error:'UPSTREAM_BUSINESS_ERROR'},502);
    const result=project(p,d);
    requireValid(!JSON.stringify(result).includes(token));
    return json({ok:true,source:'weread',result});
  } catch { return json({ok:false,error:'UPSTREAM_UNAVAILABLE_OR_INVALID'},502); }
}
export const onRequest=(context:PagesContext)=>handle(context);
