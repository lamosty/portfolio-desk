import { join } from "node:path";
import { collectX as realCollectX } from "../../src/data/x-feed";
import { countArchive as realCountArchive } from "../../scripts/archive-x-counts";
import { runXArchive as realRunXArchive } from "../../scripts/backfill-x";
import { runArchiveRead as realRunArchiveRead, saveArchiveExport as realSaveArchiveExport } from "../../scripts/archive-x";
function policy(root:string){let now=Date.now();return{stateDir:join(root,"mock-http",crypto.randomUUID()),now:()=>now,sleep:async(ms:number,signal?:AbortSignal)=>{signal?.throwIfAborted();now+=ms}}}
export const collectX=(options:Parameters<typeof realCollectX>[0])=>realCollectX({...options,httpPolicy:options.httpPolicy??policy(options.dataDir)});
export const countArchive=(read:Parameters<typeof realCountArchive>[0],options:Parameters<typeof realCountArchive>[1])=>realCountArchive(read,{...options,httpPolicy:options.httpPolicy??policy(options.dataDir)});
export const runXArchive=(options:Parameters<typeof realRunXArchive>[0],maximum?:number)=>realRunXArchive({...options,httpPolicy:options.httpPolicy??policy(options.dataDir)},maximum);
export const runArchiveRead=(read:Parameters<typeof realRunArchiveRead>[0],pricing:Parameters<typeof realRunArchiveRead>[1],options:Parameters<typeof realRunArchiveRead>[2],print?:Parameters<typeof realRunArchiveRead>[3])=>realRunArchiveRead(read,pricing,{...options,httpPolicy:options.httpPolicy??policy(options.dataDir)},print);
export const saveArchiveExport=(records:Parameters<typeof realSaveArchiveExport>[0],read:Parameters<typeof realSaveArchiveExport>[1],root:string,options:Parameters<typeof realSaveArchiveExport>[3]={})=>realSaveArchiveExport(records,read,root,{...options,httpPolicy:options.httpPolicy??policy(root)});
