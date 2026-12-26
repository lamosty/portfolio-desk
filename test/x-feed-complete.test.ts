import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import {expect,test} from "bun:test";
import {rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { xPostsFromRecords } from "../src/data/x-feed";
import {XFeedStore} from "../src/data/x-feed-store";
import {projectXContext,fullXText,fullXTextFields} from "../src/data/x-feed-media";
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=","base64"),now=Date.parse("2026-10-15T12:00:00Z");
const settings={enabled:true,handles:["fixture_a","fixture_b"],replyHandles:["fixture_a"],monthlyBudgetUsd:5,cadenceMinutes:5};
const pricedFetch=(fn:(input:any,init?:RequestInit)=>Promise<Response>)=>((input:any,init?:RequestInit)=>new URL(input).hostname==="console.x.com"?Promise.resolve(Response.json({eventTypePricing:{Post:.005,User:.01, Media: .005, Poll: .005, Place: .005},defaultCost:0})):fn(input,init))as typeof fetch;
const original={id:((BigInt(now-60000)-1288834974657n)<<22n).toString(),author_id:"100",text:"Prefix",note_post:{text:"Complete body. ".repeat(80)},created_at:"2026-10-15T11:59:00Z",conversation_id:((BigInt(now-60000)-1288834974657n)<<22n).toString(),public_metrics:{like_count:1},entities:{cashtags:[{tag:"TEST"}],urls:[{expanded_url:"https://example.com",title:"Card title"}],mentions:[{username:"fixture_c"}]},attachments:{media_keys:["3_101"]},referenced_posts:[{id:"9007199254740995",type:"quoted"},{id:"9007199254740996",type:"replied_to"}],article:{title:"Article",plain_text:"Complete article body",cover_media:{media_key:"3_104"}}};
const includes={posts:[{id:"9007199254740995",text:"Quote prefix",note_tweet:{text:"Complete legacy long quote"},created_at:"2026-10-14T11:00:00Z",attachments:{media_keys:["7_102"]}},{id:"9007199254740996",text:"Reply parent",created_at:"2026-10-14T12:00:00Z",attachments:{media_keys:["16_103"]}}],media:[{media_key:"3_101",type:"photo",url:"https://pbs.twimg.com/media/source.png",alt_text:"Chart",width:1,height:1},{media_key:"7_102",type:"video",preview_image_url:"https://pbs.twimg.com/media/video.png",variants:[{bit_rate:128000,content_type:"video/mp4",url:"https://video.twimg.com/example.mp4"}]},{media_key:"16_103",type:"animated_gif",preview_image_url:"https://pbs.twimg.com/media/gif.png",variants:[{content_type:"video/mp4",url:"https://video.twimg.com/gif.mp4"}]},{media_key:"3_104",type:"photo",url:"https://pbs.twimg.com/media/article.png"}]};
async function replay(root:string){const s=new XFeedStore(root,true);try{expect(await s.lock(new AbortController().signal)).toBe(true);return s.load(()=>{},false);}finally{await s.close();}}
test("complete capture requests articles, long bodies, variants, nested reference media and replies, with original-size unauthenticated images",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-complete-")),calls:URL[]=[];try{
 const result=await collectX({completeCapture:true,dataDir:root,settings:{...settings,handles:["fixture_a"]},getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:pricedFetch(async(input:any,init?:RequestInit)=>{const u=new URL(input);calls.push(u);if(u.hostname==="pbs.twimg.com"){expect(new Headers(init?.headers).has("authorization")).toBe(false);if(u.pathname.includes("source")||u.pathname.includes("article"))expect(u.searchParams.get("name")).toBe("orig");return new Response(png);}if(u.pathname.includes("/by/username/"))return Response.json({data:{id:"100",username:"fixture_a"}});expect(u.pathname).toBe("/2/tweets/search/all");expect(u.searchParams.get("query")).toBe("from:fixture_a -is:retweet");expect(u.searchParams.has("pagination_token")).toBe(false);expect(u.searchParams.get("max_results")).toBe("10");for(const f of ["article","note_post","entities","conversation_id","public_metrics"])expect(u.searchParams.get("post.fields")!.split(",")).toContain(f);expect(u.searchParams.get("media.fields")!.split(",")).toContain("variants");expect(u.searchParams.get("expansions")).toContain("referenced_tweets.id.attachments.media_keys");expect(u.searchParams.get("expansions")!.split(",")).not.toContain("author_id");expect(u.searchParams.get("expansions")).not.toMatch(/article\.|poll/);return Response.json({data:[original],includes,meta:{result_count:1}});})});
 expect(result).toMatchObject({status:"complete",collected:1,mediaUnavailable:0,conservativeUnits:450});const records=await replay(root),posts=xPostsFromRecords(records),ctx=projectXContext(posts[0]!.post,posts[0]!.includes,posts[0]!.images);expect(ctx.referencedPosts).toHaveLength(2);expect(ctx.quotedPosts![0]!.text).toBe("Complete legacy long quote");expect(ctx.repliedToPosts).toHaveLength(1);expect(ctx.media).toHaveLength(4);expect(ctx.media!.every(m=>m.status==="saved")).toBe(true);expect(fullXText(posts[0]!.post)).toBe(original.note_post.text);expect(posts[0]!.post.article).toEqual(original.article);expect(records.some(r=>(r.event as any).rawResponse?.data?.[0]?.article)).toBe(true);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test("payment response globally stops before the next account",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-payment-"));let posts=0,users=0;try{const result=await collectX({completeCapture:true,dataDir:root,settings,getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:pricedFetch(async(input:any)=>{const u=new URL(input);if(u.pathname.includes("/by/username/")){users++;return Response.json({data:{id:"100",username:"fixture_a"}});}posts++;return Response.json({title:"CreditsDepleted",detail:"Payment required"},{status:402});})});expect(result).toMatchObject({status:"partial",stopReason:"payment_or_credit"});expect(posts).toBe(1);expect(users).toBe(1);}finally{rmSync(root,{recursive:true,force:true});}
});
test("a missing CDN image preserves the paid page and prevents a second paid page",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-image-gate-"));let paid=0;try{const result=await collectX({completeCapture:true,dataDir:root,settings:{...settings,handles:["fixture_a"]},getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:pricedFetch(async(input:any)=>{const u=new URL(input);if(u.hostname==="pbs.twimg.com")return new Response(null,{status:404});if(u.pathname.includes("/by/username/"))return Response.json({data:{id:"100",username:"fixture_a"}});paid++;return Response.json({data:[original],includes,meta:{result_count:1,next_token:"next-fixture"}});})});expect(result).toMatchObject({status:"partial",stopReason:"images_pending",collected:1});expect(paid).toBe(1);expect(xPostsFromRecords(await replay(root))).toHaveLength(1);}finally{rmSync(root,{recursive:true,force:true});}
});
test("provider-unavailable referenced text is retained explicitly without discarding the paid original",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-deleted-ref-"));try{const result=await collectX({completeCapture:true,dataDir:root,settings:{...settings,handles:["fixture_a"]},getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:pricedFetch(async(input:any)=>{const u=new URL(input);if(u.pathname.includes("/by/username/"))return Response.json({data:{id:"100",username:"fixture_a"}});return Response.json({data:[{...original,article:undefined,attachments:undefined}],errors:[{type:"https://api.x.com/2/problems/resource-not-found",resource_id:"9007199254740995",title:"Not Found Error"}],meta:{result_count:1}});})});expect(result).toMatchObject({status:"complete",collected:1});const saved=xPostsFromRecords(await replay(root));expect(projectXContext(saved[0]!.post,saved[0]!.includes,saved[0]!.images).missingReferencedIds).toHaveLength(2);}finally{rmSync(root,{recursive:true,force:true});}
});
test("a changed provider expansion tariff blocks all paid reads",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-price-gate-"));let paid=0;try{const result=await collectX({completeCapture:true,dataDir:root,settings,getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:(async(input:any)=>{if(new URL(input).hostname==="console.x.com")return Response.json({defaultCost:0,eventTypePricing:{Post:.005,User:.01,Media:.006,Poll:.005,Place:.005}});paid++;throw Error("Must not pay after tariff change");})as typeof fetch});expect(result).toMatchObject({status:"partial",requests:0,stopReason:"pricing_unverified"});expect(paid).toBe(0);}finally{rmSync(root,{recursive:true,force:true});}
});
test("public post text mentioning payment cannot forge a provider credit failure",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-credit-text-"));try{const result=await collectX({completeCapture:true,dataDir:root,settings:{...settings,handles:["fixture_a"]},getToken:()=>"synthetic-complete-token",wallNow:()=>now,fetch:pricedFetch(async(input:any)=>{const u=new URL(input);if(u.pathname.includes("/by/username/"))return Response.json({data:{id:"100",username:"fixture_a"}});return Response.json({data:[{id:original.id,text:"A payment required or insufficient credits headline is public source text.",created_at:original.created_at}],meta:{result_count:1}});})});expect(result).toMatchObject({status:"complete",collected:1});}finally{rmSync(root,{recursive:true,force:true});}
});

test("unresolved paid responses remain unavailable across runs while other accounts advance",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-unresolved-"));let at=now,failedReads=0,healthyReads=0;try{
 const run=()=>collectX({completeCapture:true,dataDir:root,settings,getToken:()=>"synthetic-complete-token",wallNow:()=>at,fetch:pricedFetch(async(input:any)=>{
  const u=new URL(input);
  if(u.pathname.includes("/by/username/")){const a=u.pathname.endsWith("fixture_a");return Response.json({data:{id:a?"100":"101",username:a?"fixture_a":"fixture_b"}});}
  if(u.searchParams.get("query")!.startsWith("from:fixture_a ")){failedReads++;throw Error("Synthetic lost response.");}
  healthyReads++;return Response.json({meta:{result_count:0}});
 })});
 for(let round=0;round<2;round++){
  const result=await run();expect(result).toMatchObject({status:"partial",skippedAccounts:1,skipReasons:{timeline_unavailable:1},uncertainUnits:5000});
  expect(result.skipReasons?.timeline_slice_pending).toBeUndefined();
  const records=await replay(root),skips=records.filter(r=>(r.event as any).type==="account-skip"&&(r.event as any).skip.at===at);
  expect(skips).toHaveLength(1);expect(skips[0]!.event).toMatchObject({skip:{key:"handle:fixture_a",reason:"timeline_unavailable"}});
  expect(failedReads).toBe(1);expect(healthyReads).toBe(round+1);at+=300001;
 }
 }finally{rmSync(root,{recursive:true,force:true});}
});

test("article projections preserve the sharing caption as well as the full article body",()=>{
 const article={id:"9007199254740994",text:"An explicit public caption",article:{plain_text:"Full article body"}};
 expect(fullXTextFields(article)).toEqual({text:"Full article body",articlePostText:"An explicit public caption"});
 expect(fullXTextFields({...article,note_post:{text:"Complete long post"}})).toEqual({text:"Complete long post"});
 const root={id:"9007199254740995",text:"Quote",referenced_posts:[{id:article.id,type:"quoted"}]};
 expect(projectXContext(root,{posts:[article]}).quotedPosts![0]).toMatchObject({text:"Full article body",articlePostText:"An explicit public caption"});
});
