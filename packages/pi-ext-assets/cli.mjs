#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { AssetService } from '../asset-eidos/src/service.ts';
const [command,...args]=process.argv.slice(2);
const svc=new AssetService(join(process.env.JINN_HOME_DIR || join(homedir(),'.jinn'),'assets'));
try {
  let out;
  if(command==='types')out=await svc.types();
  else if(command==='overview')out=await svc.discover({limit:5});
  else if(command==='discover')out=await svc.discover(JSON.parse(args[0]||'{}'));
  else if(command==='schema')out=await svc.schema(args[0]);
  else if(command==='upgrade-schema')out={valid:await svc.upgradeSchema()};
  else if(command==='define-field')out=await svc.defineField(JSON.parse(await readFile(args[0],'utf8')));
  else if(command==='search')out=await svc.search({query:args[0]??'',type:args[1],limit:100});
  else if(command==='get')out=await svc.get(args[0],args[1]);
  else if(command==='add'){
    if(args.length!==1)throw Error('add <json-file>');
    const raw=JSON.parse(await readFile(args[0],'utf8'));
    out=await svc.add({...raw,verification:'candidate'});
  }else if(command==='import'){
    if(args.length!==1)throw Error('import <json-file>');
    const raw=JSON.parse(await readFile(args[0],'utf8'));
    if(!Array.isArray(raw)||raw.length>500)throw Error('需要最多500条记录的 JSON 数组');
    const results=[];for(const entry of raw)results.push(await svc.add({...entry,verification:'candidate'}));
    out={created:results.filter(x=>x.status==='created').length,existing:results.filter(x=>x.status==='existing').length,records:results.map(x=>({type:x.record.type,key:x.record.key,id:x.record.id,status:x.status}))};
  }else if(command==='update'){
    if(args.length!==1)throw Error('update <json-file>');
    out=await svc.update(JSON.parse(await readFile(args[0],'utf8')));
  }else if(command==='validate')out={valid:await svc.validate()};
  else throw Error('usage: types | overview | discover [json] | schema <type> | upgrade-schema | define-field <json-file> | search [query] [type] | get <type> <id> | add <json-file> | import <json-file> | update <json-file> | validate');
  console.log(JSON.stringify(out,null,2));
}catch(error){console.error(JSON.stringify({ok:false,error:error?.message??String(error)}));process.exitCode=1;}
