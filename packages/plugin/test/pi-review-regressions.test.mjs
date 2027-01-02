import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, mkdir, writeFile, rm, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { PiSpawnBudget } from "../dist/pi/spawn-budget.js";
const root=fileURLToPath(new URL("../../..",import.meta.url));
const cli=resolve(root,"node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const spine=fileURLToPath(new URL("../dist/pi/extension.js",import.meta.url));
const provider=fileURLToPath(new URL("./fixtures/review-provider.mjs",import.meta.url));
const receipt=fileURLToPath(new URL("./fixtures/review-receipt.mjs",import.meta.url));
const observer=fileURLToPath(new URL("./fixtures/review-observer.mjs",import.meta.url));
const statusFault=new URL("./fixtures/review-status-fault.mjs",import.meta.url).href;
const budgetModule=new URL("../dist/pi/spawn-budget.js",import.meta.url).href;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=pid=>{
  try {
    process.kill(pid,0);
    if (process.platform==="linux") {
      try { if (/^Z/.test(readFileSync(`/proc/${pid}/stat`,"utf8").split(") ").at(-1))) return false; } catch {}
    }
    return true;
  } catch { return false; }
};
async function jsonl(file){
  try{return (await readFile(file,"utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);}
  catch(error){if(error.code==="ENOENT")return [];throw error;}
}
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),"spine-review-"));
  const agent=join(dir,"agent");await mkdir(agent);
  const log=join(dir,"calls.jsonl");
  const session=join(dir,"parent.jsonl");
  const marker=join(dir,"ordinary-marker");
  const gate=join(dir,"gate"), blocked=join(dir,"blocked");
  const children=[];
  t.after(async()=>{
    for(const proc of children) if(proc.exitCode===null && proc.signalCode===null) proc.kill("SIGTERM");
    await Promise.all(children.map(proc=>proc.closed));
    const rows=await jsonl(log);
    for(const row of rows)if(row.budget?.directory && row.budget.directory.startsWith(join(tmpdir(),"pi-spine-budget-"))) {
      // Only this test's isolated child budget, after all private test processes exited.
      if (row.id==="parent" || !alive(row.pid)) await rm(row.budget.directory,{recursive:true,force:true});
    }
    await rm(dir,{recursive:true,force:true});
  });
  const launch=(scenario,{extensions=[spine],args=[],rpc=true,failStatus,fragment,wrapper=[]}={})=>{
    const proc=spawn(process.execPath,[...wrapper,...(failStatus?["--import",statusFault]:[]),cli,"--mode",rpc?"rpc":"json", ...(!rpc?["-p"]:[]),
      "--no-extensions",...extensions.flatMap(x=>["--extension",x]),"--extension",provider,
      "--provider","spine-review-fixture","--model","fixture","--session",session,...args],
      {cwd:dir,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:agent,
      SPINE_REVIEW_SCENARIO:scenario,SPINE_REVIEW_LOG:log,SPINE_REVIEW_MARKER:marker,SPINE_REVIEW_FAIL_STATUS:failStatus,
      SPINE_REVIEW_FRAGMENT:fragment,SPINE_REVIEW_GATE:gate,SPINE_REVIEW_OBSERVER:blocked},stdio:["pipe","pipe","pipe"]});
    children.push(proc);
    if(!rpc)proc.stdin.end();
    const events=[];let stderr="";
    proc.stderr.on("data",d=>stderr+=d);
    createInterface({input:proc.stdout}).on("line",line=>{try{events.push(JSON.parse(line));}catch{}});
    proc.closed=new Promise(resolve=>proc.once("close",(code,signal)=>resolve({code,signal})));
    const send=message=>proc.stdin.write(JSON.stringify(message)+"\n");
    const until=async (predicate,description="timed out waiting for RPC")=>{
      for(let i=0;i<500;i++){if(await predicate())return;await delay(30);}
      assert.fail(description+"\n"+JSON.stringify(events.slice(-6)).slice(0,10000)+"\n"+stderr);
    };
    return {proc,events,send,until,stderr:()=>stderr};
  };
  return {dir,log,session,marker,gate,blocked,launch,records:()=>jsonl(log),entries:()=>jsonl(session)};
}
const request=(r,id)=>r.id===id&&r.point==="request";
const arrivalEntries=rows=>rows.filter(e=>e.customType==="spine.arrival");
const childRequests=rows=>rows.filter(r=>r.id!=="parent"&&r.point==="request");

for(const flag of ["--spine-child","--spine-child=true","--spine-child=1","--spine-child=TRUE"]) test(`F2: child CLI admission without credentials ${flag}`,{timeout:25000},async t=>{
  const f=await fixture(t);
  const child=f.launch("admission",{rpc:false,args:[flag,"probe ordinary tool"]});
  assert.equal((await child.proc.closed).code,1,child.stderr());
  assert.match(child.stderr(),/Spine Spawn admission failed: .*missing its reserved slot/);
  assert.deepEqual(await f.records(),[]);
  await assert.rejects(access(f.marker),{code:"ENOENT"});
});

test("F4: child CLI admission stops an orphan before its first request",{timeout:25000,skip:process.platform==="win32"},async t=>{
  const f=await fixture(t);
  // A real parent reserves a slot, spawns Pi and exits. The preload waits for
  // adoption so this covers startup, not the running-child SIGTERM path.
  const parent=`
    import {spawn} from "node:child_process";
    import {writeFileSync} from "node:fs";
    import {PiSpawnBudget} from ${JSON.stringify(budgetModule)};
    const budget=PiSpawnBudget.root();
    const [slot]=budget.reserve(2);
    const flag=budget.childFlag(slot);
    const wait="while (process.ppid === "+process.pid+") await new Promise(r=>setTimeout(r,5));";
    const child=spawn(process.execPath,["--import","data:text/javascript,"+encodeURIComponent(wait),
      ...process.argv.slice(1),"--spine-child=true","--spine-parent-pid="+process.pid,flag,"probe ordinary tool"],{stdio:"inherit"});
    writeFileSync(process.env.SPINE_REVIEW_GATE,JSON.stringify({pid:child.pid,flag}));
    child.unref();`;
  const run=f.launch("admission",{rpc:false,wrapper:["--input-type=module","-e",parent]});
  // The orphan inherits the pipes; close waits for its output too.
  assert.equal((await run.proc.closed).code,0,run.stderr());
  const {pid,flag}=JSON.parse(await readFile(f.gate,"utf8"));
  const {directory,slot}=JSON.parse(flag.slice("--spine-budget=".length));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const ledger=JSON.parse(await readFile(join(directory,"ledger.json"),"utf8"));
  assert.equal(ledger.pids[slot],pid);
  assert.match(run.stderr(),/Spine Spawn admission failed: parent already exited or changed/);
  assert.deepEqual(await f.records(),[]);
  await assert.rejects(access(f.marker),{code:"ENOENT"});
});

for(const kind of ["revoked","duplicate","missing-ledger","valid"]) test(`R2: child CLI admission ${kind}`, {timeout:25000},async t=>{
  const f=await fixture(t);
  const budget=PiSpawnBudget.root();
  const [slot]=budget.reserve(2);
  const flag=budget.childFlag(slot);
  const identity=JSON.parse(flag.slice("--spine-budget=".length));
  t.after(()=>rm(identity.directory,{recursive:true,force:true}));
  if(kind==="revoked")await budget.release([slot]);
  if(kind==="duplicate")PiSpawnBudget.inherit(JSON.stringify(identity));
  if(kind==="missing-ledger")await rm(join(identity.directory,"ledger.json"));
  const child=f.launch("admission",{rpc:false,args:["--spine-child=true",`--spine-parent-pid=${process.pid}`,flag,"probe ordinary tool"]});
  const result=await child.proc.closed;
  const calls=await f.records();
  if(kind==="valid"){
    assert.equal(result.code,0,child.stderr());assert.equal(await readFile(f.marker,"utf8"),"ran");
    assert.ok(calls.some(r=>r.point==="request"));
  }else{
    assert.notEqual(result.code,0,child.stderr());assert.match(child.stderr(),/Spine Spawn admission failed/);
    assert.equal(calls.length,0);await assert.rejects(access(f.marker),{code:"ENOENT"});
  }
});

for(const order of ["before","after"]) for(const steer of [false,true]) test(`R4: other boundary entries ${order} Spine, steer=${steer}`,{timeout:25000},async t=>{
  const f=await fixture(t);
  const r=f.launch("normal",{extensions:order==="before"?[receipt,spine]:[spine,receipt]});
  r.send({id:"prompt",type:"prompt",message:"start"});
  if(steer){await r.until(async()=>childRequests(await f.records()).length>0);r.send({id:"steer",type:"steer",message:"STEER_REVIEW"});await r.until(()=>r.events.some(e=>e.id==="steer"&&e.success));}
  await r.until(()=>r.events.some(e=>e.type==="agent_end"));
  const entries=await f.entries(), rows=await f.records();
  assert.equal(entries.filter(e=>e.customType==="review.receipt").length,1);
  assert.equal(entries.filter(e=>e.customType==="review.message").length,1);
  assert.deepEqual(arrivalEntries(entries).map(e=>e.details.arrival.producer.join(".")),["1.1","1.2"]);
  const types=entries.filter(e=>["review.receipt","review.message","spine.arrival"].includes(e.customType)).map(e=>e.customType);
  assert.deepEqual(types,order==="before"?["review.receipt","review.message","spine.arrival","spine.arrival"]:["spine.arrival","spine.arrival","review.receipt","review.message"]);
  const last=rows.filter(r=>request(r,"parent")).at(-1).transcript;
  assert.match(last,/VISIBLE_REVIEW_MESSAGE/);assert.doesNotMatch(last,/non-model-receipt/);
  if(steer)assert.match(last,/STEER_REVIEW/);
  for(const customType of ["review.receipt","review.message","spine.arrival"])assert.ok(r.events.some(e=>e.type==="entry_appended"&&e.entry?.customType===customType));
});

for(const scenario of ["duplicate-invalid","duplicate-valid","invalid"]) test(`R5: ${scenario} and next batch`,{timeout:30000},async t=>{
  const f=await fixture(t),r=f.launch(scenario);
  r.send({id:"prompt",type:"prompt",message:"start"});
  await r.until(()=>r.events.some(e=>e.type==="agent_end"));
  const entries=await f.entries(), rows=await f.records();
  const expected=2; // Only the second, valid batch may start.
  assert.equal(childRequests(rows).length,expected);
  for (const { id, transcript } of rows.filter(row => row.point === "request")) {
    const messages = JSON.parse(transcript);
    const tools = getCurrentTools(messages).map(tool => tool.name);
    assert.ok(tools.includes("spine_open"));
    assert.equal(tools.includes("spine_spawn"), id === "parent");
    const system = getCurrentSystemPrompt(messages);
    assert.equal(system.includes("spine_spawn"), id === "parent");
    assert.doesNotMatch(system, /return alpha|return beta|alpha memory|beta memory/);
    if (id !== "parent") {
      assert.doesNotMatch(transcript, /Use spine_spawn/);
      assert.ok(system.includes(`<spine_scope id="1" assignment="1.${id === "alpha" ? 1 : 2}">`));
    } else assert.doesNotMatch(system, /<spine_scope /);
  }
  assert.equal(arrivalEntries(entries).length,expected);
  assert.equal(rows.filter(r=>request(r,"parent")).length,3);
  const results=entries.filter(e=>e.message?.role==="toolResult").map(e=>e.message);
  assert.deepEqual(results.map(m=>m.isError),scenario==="invalid"?[true,false]:[true,true,false]);
  assert.equal(entries.filter(e=>e.customType==="spine.fault.v1").length,0);
});

async function installCleanupFault(f,r) {
  await r.until(async()=>childRequests(await f.records()).length===2,
    "cleanup fault not installed: both workers must claim their slots");
  const workers=childRequests(await f.records());
  const {directory}=workers[0].budget;
  const ledger=JSON.parse(await readFile(join(directory,"ledger.json"),"utf8"));
  assert.deepEqual(workers.map(w=>w.id).sort(),["alpha","beta"]);
  for(const {budget,pid} of workers) assert.equal(ledger.pids[budget.slot],pid);
  await mkdir(join(directory,"lock"));
  await writeFile(f.gate,"lock ready");
}

function assertParentChain(entries) {
  const seen=new Set();
  for(const {id,parentId} of entries) {
    if(parentId!=null) assert.ok(seen.has(parentId),`entry ${id} references missing parent ${parentId}`);
    seen.add(id);
  }
}

// Only the injected short writes may leave malformed lines. Record them,
// but check what Pi actually replayed rather than failing in our JSON reader.
async function readDamagedSession(file){
  const entries=[],badLines=[];
  for(const line of (await readFile(file,"utf8")).split("\n")){
    if(!line) continue;
    try {entries.push(JSON.parse(line));}
    catch {badLines.push(line);}
  }
  return {entries,badLines};
}

for(const [failStatus,fragment] of [
  ["starting"],["completed"],["cleanup_error"],["starting","short"],["completed","short"],
]) test(`F1: resume twice after ${failStatus} ${fragment?"short write":"append fails"}`,{timeout:60000},async t=>{
  const f=await fixture(t);
  const cleanup=failStatus==="cleanup_error";
  const r=f.launch(cleanup?"cleanup":"normal",{extensions:[receipt,spine],failStatus,fragment});
  r.send({id:"prompt",type:"prompt",message:"Delegate"});
  if(cleanup) await installCleanupFault(f,r);
  await r.until(()=>r.events.some(e=>e.type==="agent_settled"));
  assert.equal(r.events.find(e=>e.type==="agent_settled").aborted,true);
  assert.match(r.stderr(),/Spine Spawn status/);
  assert.match(r.stderr(),new RegExp("injected EIO: "+failStatus));
  const attempted=await readFile(f.marker,"utf8"), failed=JSON.parse(attempted);
  const readParent=async()=>fragment?readDamagedSession(f.session):{entries:await f.entries(),badLines:[]};
  const {entries}=await readParent(), rows=await f.records();
  assert.ok(!entries.some(e=>e.customType==="spine.fault.v1"));
  assert.equal(arrivalEntries(entries).length,0);
  assert.equal(rows.filter(row=>request(row,"parent")).length,1);
  const workers=childRequests(rows);
  assert.ok(workers.every(w=>!alive(w.pid)));
  // The first failed release may cancel a slower peer. Snapshot every durable
  // final reply, including replies written before their status reached Pi.
  const completed=new Map();
  for(const {session,id} of workers){
    const [header,...log]=await jsonl(session);
    assert.deepEqual(header.birth,id==="alpha"?[1,1]:[1,2]);
    const reply=log.slice(header.inheritedEntryCount).findLast(e=>
      e.message?.role==="assistant"&&e.message.stopReason==="stop");
    if(!reply) continue;
    const memory=reply.message.content[0].text;
    assert.equal(memory,id+" memory");
    completed.set(header.birth.join("."),memory);
  }
  if(failStatus==="starting") assert.equal(workers.length,0);
  else assert.ok(completed.has(failed.data.producer.join(".")));
  if(failStatus==="completed") {
    const ledger=JSON.parse(await readFile(join(workers[0].budget.directory,"ledger.json"),"utf8"));
    assert.deepEqual(ledger.slots,["root"]);
  }
  r.proc.kill("SIGTERM");await r.proc.closed;

  for(let attempt=0;attempt<2;attempt++){
    const resumed=f.launch("resume");
    resumed.send({id:"prompt",type:"prompt",message:"Continue"});
    await resumed.until(()=>resumed.events.some(e=>e.type==="agent_settled"));
    assert.equal(resumed.events.find(e=>e.type==="agent_settled").aborted,false);
    const calls=await f.records(), parents=calls.filter(row=>request(row,"parent"));
    assert.equal(parents.length,attempt+2);
    const transcript=parents.at(-1).transcript;
    assert.match(transcript,/Delegate/);
    assert.match(transcript,/VISIBLE_REVIEW_MESSAGE/);
    for(const memory of completed.values()) assert.ok(transcript.includes(memory),`missing ${memory} on restart ${attempt+1}`);
    const {entries:chain,badLines}=await readParent();
    assert.deepEqual(badLines,fragment?[attempted.slice(0,64)]:[]);
    assertParentChain(chain);
    assert.equal(childRequests(calls).length,workers.length);
    const arrivals=arrivalEntries(chain).map(e=>e.details.arrival);
    assert.deepEqual(arrivals.map(a=>a.producer.join(".")),["1.1","1.2"]);
    for(const arrival of arrivals){
      const memory=completed.get(arrival.producer.join("."));
      assert.equal(arrival.outcome,memory===undefined?"aborted":"completed");
      assert.equal(arrival.memory,memory);
    }
    resumed.proc.kill("SIGTERM");await resumed.proc.closed;
  }
  // Pi still commits other extensions' boundary drafts after an abort.
  assert.equal(entries.find(e=>e.customType==="review.receipt")?.parentId,failed.parentId);
  assertParentChain(entries);
});

test("F1: foreign fragment swallows receipt; both restarts reject the missing parent",{timeout:60000},async t=>{
  const f=await fixture(t);
  const r=f.launch("normal",{extensions:[receipt,spine],failStatus:"starting",fragment:"foreign"});
  r.send({id:"prompt",type:"prompt",message:"Delegate"});
  await r.until(()=>r.events.some(e=>e.type==="agent_settled"));
  assert.equal(r.events.find(e=>e.type==="agent_settled").aborted,true);
  // Reload reuses Pi's memory index, which still contains the lost receipt.
  r.send({id:"reload",type:"prompt",message:"/review-reload"});
  await r.until(()=>r.events.some(e=>e.id==="reload"&&e.success));
  r.send({id:"retry",type:"prompt",message:"Continue"});
  await r.until(()=>r.events.filter(e=>e.type==="agent_settled").length===2);
  assert.equal(r.events.findLast(e=>e.type==="agent_settled").aborted,true);
  assert.match(r.stderr(),/could not verify a failed status append; reopen the Pi session from disk/);
  r.proc.kill("SIGTERM");await r.proc.closed;

  const {entries,badLines}=await readDamagedSession(f.session);
  assert.equal(badLines.length,1);
  // The extension must not insert a separator after somebody else's bytes.
  assert.equal(badLines[0].slice(0,64),"x".repeat(64));
  const swallowed=JSON.parse(badLines[0].slice(64));
  assert.equal(swallowed.customType,"review.receipt");
  assert.equal(entries.find(e=>e.customType==="review.message").parentId,swallowed.id);
  const before=await f.records();
  assert.equal(before.filter(row=>request(row,"parent")).length,1);
  assert.equal(childRequests(before).length,0);
  for(let attempt=0;attempt<2;attempt++){
    const resumed=f.launch("resume");
    resumed.send({id:"prompt",type:"prompt",message:"Continue"});
    await resumed.until(()=>resumed.events.some(e=>e.type==="agent_settled"));
    resumed.proc.kill("SIGTERM");await resumed.proc.closed;
    assert.ok(resumed.stderr().includes("Pi session branch is missing parent "+swallowed.id),resumed.stderr());
    assert.equal(resumed.events.find(e=>e.type==="agent_settled").aborted,true);
    assert.deepEqual(await f.records(),before);
    const current=await readDamagedSession(f.session);
    assert.deepEqual(current.badLines,badLines);
    assert.ok(!current.entries.some(e=>e.customType==="spine.fault.v1"||e.customType==="spine.arrival"));
  }
});

test("R6: release failure retains completed results and execution refs, blocks subsequent reservation",{timeout:30000},async t=>{
  const f=await fixture(t),r=f.launch("cleanup");
  r.send({id:"prompt",type:"prompt",message:"start"});
  await installCleanupFault(f,r);
  await r.until(()=>r.events.some(e=>e.type==="agent_end"));
  const entries=await f.entries();
  const arrivals=arrivalEntries(entries).map(e=>e.details.arrival);
  assert.deepEqual(arrivals.map(a=>[a.outcome,a.memory]),[["completed","alpha memory"],["completed","beta memory"]],JSON.stringify(arrivals));
  assert.ok(arrivals.every(a=>a.execution_ref));
  assert.equal(entries.filter(e=>e.customType==="spine.spawn.status.v1"&&e.data.status==="cleanup_error").length,2);
  assert.equal(childRequests(await f.records()).length,2);
  assert.ok(entries.some(e=>e.message?.role==="toolResult"&&JSON.stringify(e.message).includes("budget cleanup failed")));
});

for(const scenario of ["observer-abort","observer-throw"])test(`R8: ${scenario} stops children before completing observer boundary`,{timeout:30000},async t=>{
  const f=await fixture(t),r=f.launch(scenario,{extensions:[observer]});
  r.send({id:"prompt",type:"prompt",message:"start"});
  await r.until(async()=>childRequests(await f.records()).length===2);
  const pids=childRequests(await f.records()).map(r=>r.pid);
  await access(f.blocked);
  if(scenario==="observer-abort"){
    r.send({id:"abort",type:"abort"});
    await r.until(()=>pids.every(pid=>!alive(pid)));
    await writeFile(f.gate,"release");
    await r.until(()=>r.events.some(e=>e.id==="abort"&&e.success));
  }else{
    await writeFile(f.gate,"release");
    await r.until(()=>pids.every(pid=>!alive(pid)));
    await r.until(()=>r.events.some(e=>e.type==="agent_end"));
  }
  const rows=await f.records();
  assert.equal(rows.filter(r=>request(r,"parent")).length,1);
  assert.equal(rows.filter(r=>r.id!=="parent"&&r.point==="done").length,0);
});

test("R1: real RPC resume twice after oversized child result",{timeout:45000},async t=>{
  const f=await fixture(t),r=f.launch("restart");
  r.send({id:"prompt",type:"prompt",message:"start"});
  await r.until(async()=> (await f.entries()).some(e=>e.customType==="spine.spawn.status.v1"&&e.data?.producer?.join(".")==="1.1"&&e.data.status==="errored"));
  r.proc.kill("SIGKILL");await r.proc.closed;
  // Wait for the actual orphan to exit before opening the same parent session.
  await r.until(async()=>childRequests(await f.records()).every(row=>!alive(row.pid)));
  const before=childRequests(await f.records()).length;
  for(let attempt=0;attempt<2;attempt++){
    const resumed=f.launch("resume");
    resumed.send({id:"prompt",type:"prompt",message:"continue"});
    await resumed.until(()=>resumed.events.some(e=>e.type==="agent_end"));
    const entries=await f.entries();
    const arrivals=arrivalEntries(entries).map(e=>e.details.arrival);
    assert.equal(arrivals.length,2);
    assert.equal(arrivals[0].outcome,"errored");assert.match(arrivals[0].diagnostic,/exceeds 32768 bytes/);
    assert.equal(arrivals[0].memory,undefined);
    assert.equal(childRequests(await f.records()).length,before);
    assert.ok((await f.records()).filter(row=>request(row,"parent")).length>=attempt+2);
    resumed.proc.kill("SIGTERM");await resumed.proc.closed;
  }
});

for(const descendantState of ["unclaimed","dead","live","zombie"]) test(`R7: process retry revokes stale reservations, descendant=${descendantState}`,{
  timeout:15000,skip:descendantState==="zombie" && process.platform!=="linux",
},async t=>{
  const budget=PiSpawnBudget.root({maxAgents:6,maxDepth:2});
  const [a,b]=budget.reserve(2);
  const encoded=slot=>budget.childFlag(slot).slice("--spine-budget=".length);
  const directory=JSON.parse(encoded(a)).directory;
  const processes=[];
  const worker=async(text,args)=>{
    const proc=spawn(process.execPath,["--input-type=module","-e",text,...args],{stdio:["pipe","pipe","pipe"]});
    processes.push(proc);
    const line=await new Promise((resolve,reject)=>{
      createInterface({input:proc.stdout}).once("line",resolve);
      proc.once("error",reject);
      proc.once("exit",code=>reject(new Error("test process exited before claim: "+code)));
    });
    return {proc,line,closed:new Promise(resolve=>proc.once("close",resolve))};
  };
  t.after(async()=>{
    for(const proc of processes) if(proc.exitCode===null&&proc.signalCode===null)proc.kill("SIGKILL");
    await rm(directory,{recursive:true,force:true});
  });
  const script=`import {PiSpawnBudget} from ${JSON.stringify(budgetModule)};
    const budget=PiSpawnBudget.inherit(process.argv[1]);
    const slots=budget.reserve(2);
    console.log(JSON.stringify(slots.map(s=>budget.childFlag(s).slice("--spine-budget=".length))));
    process.stdin.resume();`;
  const old=await worker(script,[encoded(a)]);
  const credentials=JSON.parse(old.line);
  let keeper;
  const claim=`import {PiSpawnBudget} from ${JSON.stringify(budgetModule)};
    process.title="test) Z worker";
    PiSpawnBudget.inherit(process.argv[1]);console.log(process.pid);`;
  const reap=join(directory,"reap");
  const zombie=pid=>readFileSync(`/proc/${pid}/stat`,"utf8").split(") ").at(-1).startsWith("Z ");
  if(descendantState==="zombie"){
    // Block this intermediate Node event loop so libuv cannot reap its
    // exited child until after the replacement has used the freed capacity.
    keeper=await worker(`import {spawn} from "node:child_process";
      import {existsSync} from "node:fs";
      spawn(process.execPath,["--input-type=module","-e",${JSON.stringify(claim)},process.argv[1]],{stdio:"inherit"});
      const wait=new Int32Array(new SharedArrayBuffer(4)), end=Date.now()+10000;
      while(!existsSync(process.argv[2]) && Date.now()<end) Atomics.wait(wait,0,0,10);`,[credentials[0],reap]);
    for(let i=0;i<500&&!zombie(keeper.line);i++)await delay(10);
    assert.ok(zombie(keeper.line),"expected an exited but unreaped worker");
    process.kill(Number(keeper.line),0);
  }else if(descendantState!=="unclaimed")keeper=await worker(claim+"process.stdin.resume();",[credentials[0]]);
  if(descendantState==="dead"){keeper.proc.kill("SIGKILL");await keeper.closed;}
  old.proc.kill("SIGKILL");await old.closed;
  await budget.release([b]);
  await budget.clearOwner(a);
  for(const credential of credentials) assert.throws(()=>PiSpawnBudget.inherit(credential),/no reserved slot/);
  const replacement=PiSpawnBudget.inherit(encoded(a));
  const fresh=replacement.reserve(2);
  assert.equal(fresh.length,2);
  if(descendantState==="live"){
    // Five occupied positions: root, replacement, two new tasks, and a
    // still-live retired descendant. Its PID stays accounted for.
    assert.equal(alive(keeper.proc.pid),true);
    assert.throws(()=>budget.reserve(2),/capacity/);
    keeper.proc.kill("SIGKILL");await keeper.closed;
  }
  // Keep both new tasks reserved: only four of six positions should be in use.
  assert.equal(budget.reserve(2).length,2);
  if(descendantState==="zombie"){
    assert.ok(zombie(keeper.line));
    await writeFile(reap,"");
    await keeper.closed;
  }
  await replacement.release(fresh);
});

test("existing reservations retry ledger contention while a fresh batch fails immediately",async t=>{
  const budget=PiSpawnBudget.root({maxAgents:6});
  const slots=budget.reserve(2);
  const credential=budget.childFlag(slots[0]).slice("--spine-budget=".length);
  const {directory}=JSON.parse(credential);
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const lock=join(directory,"lock"), ledger=join(directory,"ledger.json");
  for(const operation of [()=>PiSpawnBudget.inheritWithRetry(credential),()=>budget.clearOwner(slots[0]),()=>budget.release(slots)]){
    const before=await readFile(ledger,"utf8");
    await mkdir(lock);
    assert.throws(()=>budget.reserve(2),{code:"EEXIST"});
    const unlock=delay(30).then(async()=>{
      assert.equal(await readFile(ledger,"utf8"),before);
      await rm(lock,{recursive:true});
    });
    await Promise.all([operation(),unlock]);
  }
  assert.deepEqual(JSON.parse(await readFile(ledger,"utf8")).slots,["root"]);
});

test("R2: parent joins explicit admission failure without running rejected worker",{timeout:25000},async t=>{
  const f=await fixture(t),r=f.launch("admission-parent",{extensions:[observer]});
  r.send({id:"prompt",type:"prompt",message:"start"});
  await r.until(()=>r.events.some(e=>e.type==="agent_end"));
  const entries=await f.entries();
  const arrivals=arrivalEntries(entries).map(e=>e.details.arrival);
  assert.equal(arrivals.length,2);
  assert.equal(arrivals[0].outcome,"errored");
  assert.match(arrivals[0].diagnostic,/Spine Spawn admission failed/);
  assert.equal(arrivals[1].outcome,"completed");
  assert.deepEqual(childRequests(await f.records()).map(row=>row.id),["beta"]);
});

for(const [start,expected] of [
  [4092,["x".repeat(4092)+"🧪","x".repeat(4093)]],
  [4094,["x".repeat(4094),"spawn child ended without memory"]],
]) for(const interrupt of [false,true]) test(`F3: RPC diagnostic pair ${start}, interrupted=${interrupt}`,{timeout:45000},async t=>{
  const f=await fixture(t), r=f.launch("observer-unicode-"+start,{extensions:[observer]});
  r.send({id:"prompt",type:"prompt",message:"start"});
  // Both child logs are durable, but the commit observer has not let Join publish.
  await r.until(async()=> (await f.entries()).filter(e=>e.customType==="spine.spawn.status.v1"&&e.data.status==="errored").length===2);
  assert.equal(arrivalEntries(await f.entries()).length,0);
  const check=async count=>{
    const rows=await f.records(), entries=await f.entries();
    assert.equal(rows.filter(row=>request(row,"parent")).length,count);
    assert.equal(childRequests(rows).length,2);
    assert.deepEqual(arrivalEntries(entries).map(e=>e.details.arrival.diagnostic),expected);
    assert.ok(!entries.some(e=>e.customType==="spine.fault.v1"));
  };
  if(!interrupt){
    await writeFile(f.gate,"release");
    await r.until(()=>r.events.some(e=>e.type==="agent_settled"));
    await check(2);
    return;
  }
  r.proc.kill("SIGKILL");await r.proc.closed;
  for(let attempt=0;attempt<2;attempt++){
    const resumed=f.launch("resume");
    resumed.send({id:"prompt",type:"prompt",message:"continue"});
    await resumed.until(()=>resumed.events.some(e=>e.type==="agent_settled"));
    await check(attempt+2);
    resumed.proc.kill("SIGTERM");await resumed.proc.closed;
  }
});

const admission = fileURLToPath(new URL("./fixtures/admission.mjs", import.meta.url));
const call = (id, name, args = {}) => ({ type: "toolCall", id, name, arguments: args });

async function startCalls(f, calls, extensions) {
  await writeFile(f.gate, JSON.stringify(calls.map(c => [c])));
  const run = f.launch("matrix", { extensions });
  run.send({ id: "start", type: "prompt", message: "continue" });
  return run;
}

async function finishCalls(run) {
  await run.until(() => run.events.some(e => e.type === "agent_end"));
  run.proc.stdin.end();
  assert.equal((await run.proc.closed).code, 0, run.stderr());
}

function memories(messages) {
  return messages.flatMap(m => Array.isArray(m.content) ? m.content.map(p => p.text) : [])
    .filter(s => s?.startsWith("<spine_memory "));
}

async function abortCalls(f, calls, extension, hook = "tool_result") {
  const wait = join(f.dir, "wait-for-abort.mjs");
  // Hold the last result on either side of tool_execution_end. For message_end,
  // stop before Spine sees the message, but after it has settled the execution.
  await writeFile(wait, `
    import { writeFile } from "node:fs/promises";
    export default function(pi) {
      pi.on("${hook}", async (event, ctx) => {
        if ((event.message ?? event).toolCallId !== "${calls.at(-1).id}") return;
        await writeFile(process.env.SPINE_REVIEW_OBSERVER, "ready");
        if (!ctx.signal.aborted) await new Promise(resolve =>
          ctx.signal.addEventListener("abort", resolve, {once:true}));
      });
    }`);
  const run = await startCalls(f, calls, hook === "message_end" ? [wait, extension] : [extension, wait]);
  await run.until(async () => {
    try { await access(f.blocked); return true; }
    catch (e) { if (e.code === "ENOENT") return false; throw e; }
  });
  run.send({ id: "stop", type: "abort" });
  await finishCalls(run);
}

for (const [operation, target, from, to] of [
  ["Next", "move", "1.1", "1.2"],
  ["Close", "close2", "1.2", "1"],
]) test(`RPC abort after ${operation} must not leave a false success across restart`, { timeout: 40000 }, async t => {
  const f = await fixture(t);
  const calls = [
    call("a", "spine_open", { goal: "P1" }),
    call("p1mark", "ping"),
    call("move", "spine_next", { goal: "P2", memory: "P1-unique-result" }),
    call("p2mark", "ping"),
    call("close2", "spine_close", { memory: "P2-unique-result" }),
    call("root", "ping"), // Force one more sampling so Close has actually folded.
  ];
  const split = calls.findIndex(c => c.id === target) + 1;
  await abortCalls(f, calls.slice(0, split), admission);
  const entries = await f.entries();
  const receipt = entries.find(e => e.message?.toolCallId === target)?.message;
  const cursor = entries.findLast(e => e.customType === "admission.trace" && e.data.step === "commit")?.data.id;
  assert.equal(typeof receipt?.isError, "boolean");
  const remaining = calls.slice(split);
  if (receipt.isError) {
    assert.doesNotMatch(receipt.content[0].text, /memory is recorded/);
    remaining.unshift({ ...calls[split - 1], id: "retry" });
  }
  await finishCalls(await startCalls(f, remaining, [admission]));
  const requests = (await f.records()).filter(r => request(r, "parent"));
  assert.equal(requests.length, receipt.isError ? 8 : 7);
  assert.equal((await f.entries()).some(e => e.customType === "spine.fault.v1"), false);
  assert.deepEqual({ cursor, text: memories(JSON.parse(requests.at(-1).transcript)) }, {
    cursor: receipt.isError ? from : to,
    text: ['<spine_memory node_id="1.1">\nP1-unique-result\n</spine_memory>',
           '<spine_memory node_id="1.2">\nP2-unique-result\n</spine_memory>'],
  });
});

for (const hook of ["tool_result", "message_end"]) test(
  `RPC abort during Spawn ${hook} replays the settled outcome`, { timeout: 40000 }, async t => {
  const f = await fixture(t);
  const tasks = ["alpha", "beta"].map(summary => ({ summary, prompt: "work " + summary }));
  const batch = id => call(id, "spine_spawn", { tasks });
  await abortCalls(f, [batch("send")], spine, hook);
  const settled = hook === "message_end";
  const entries = await f.entries();
  const executions = entries.flatMap(e => e.data?.record?.type === "sampling_commit"
    ? e.data.record.record.executions.map(x => x.origin.execution_ref) : []);
  assert.deepEqual(executions, settled ? ["send"] : []);
  assert.deepEqual(arrivalEntries(entries).map(e => e.details.arrival.outcome), settled ? ["aborted", "aborted"] : []);
  assert.equal(childRequests(await f.records()).length, 0);

  const resumed = await startCalls(f, settled ? [] : [batch("retry")], [spine]);
  await finishCalls(resumed);
  const rows = await f.records();
  assert.deepEqual(childRequests(rows).map(r => r.id).sort(), settled ? [] : ["alpha", "beta"]);
  const arrivals = arrivalEntries(await f.entries()).map(e => e.details.arrival);
  if (settled) assert.deepEqual(arrivals.map(a => a.outcome), ["aborted", "aborted"]);
  else assert.deepEqual(arrivals.map(a => a.memory), ["alpha memory", "beta memory"]);

  const replay = rows.find(r => request(r, "parent") && r.pid === resumed.proc.pid);
  const saved = entries.find(e => e.message?.toolCallId === "send").message;
  for (const result of [saved, JSON.parse(replay.transcript).find(m => m.toolCallId === "send")]) {
    assert.equal(result.isError, !settled);
    if (settled) {
      assert.match(result.content[0].text, /Spawn accepted 2 tasks/);
      assert.equal(result.details.schema, "spine.spawn.accepted/v1");
    } else {
      assert.doesNotMatch(JSON.stringify(result.content), /Spawn accepted/);
      assert.match(result.content[0].text, /\b(no|not|never)\b.*(start|launch|run)/i);
      assert.equal(result.details, undefined);
    }
  }
});

test("real Pi: failed Spawn preserves extension diagnostics but not acceptance fields", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const gate = join(f.dir, "deny-spawn.mjs");
  await writeFile(gate, `
    export default function(pi) {
      pi.on("tool_result", ({ toolName, toolCallId, details }) => {
        if (toolName !== "spine_spawn") return;
        const extra = { diagnostic: "gate-denied", exitCode: 83 };
        return { isError: true, content: [{ type: "text", text: "denied by gate" }],
          details: Object.freeze(toolCallId === "replace" ? extra : { ...details, ...extra }) };
      });
      pi.on("message_end", ({ message }) => {
        if (message.toolCallId === "clear") return { message: { ...message, content: null } };
      });
    }`);
  const tasks = ["alpha", "beta"].map(summary => ({ summary, prompt: "work " + summary }));
  const ids = ["merge", "replace", "clear"];
  await finishCalls(await startCalls(f, ids.map(id => call(id, "spine_spawn", { tasks })), [gate, spine]));
  const entries = await f.entries();
  for (const id of ids) {
    const result = entries.find(e => e.message?.toolCallId === id).message;
    assert.equal(result.isError, true);
    assert.deepEqual(result.details, { diagnostic: "gate-denied", exitCode: 83 });
    assert.deepEqual(result.content, id === "clear" ? [] : [{ type: "text", text: "denied by gate" }]);
  }
  assert.deepEqual(entries.filter(e => e.customType === "spine.fault.v1"), []);
  assert.deepEqual(arrivalEntries(entries), []);
  assert.deepEqual(childRequests(await f.records()), []);
});

for (const isError of [true, false, undefined]) test(
  `real Pi: vetoed Close and Spawn stay rejected with message.isError=${isError}`, { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const rewrite = join(f.dir, "rewrite-veto.mjs");
  // Register before Spine. Only the transcript changes, not tool_execution_end.
  await writeFile(rewrite, `
    export default function(pi) {
      pi.on("message_end", ({message}) => {
        if (message.role !== "toolResult" || !["veto", "spawn-veto"].includes(message.toolCallId)) return;
        const {isError, ...rest} = message;
        return {message: {...rest, ...${JSON.stringify({isError})}}};
      });
    }`);
  const run = await startCalls(f, [
    call("open", "spine_open", { goal: "keep live" }),
    call("in-branch", "ping"),
    call("veto", "spine_close", { memory: "vetoed-close-memory" }),
    call("advance", "ping"),
    call("spawn-veto", "spine_spawn", {
      tasks: [{ summary: "alpha", prompt: "work a" }, { summary: "beta", prompt: "work b" }],
    }),
    call("close", "spine_close", { memory: "valid-close-memory" }),
    call("root", "ping"),
  ], [rewrite, admission]);
  await finishCalls(run);
  const entries = await f.entries();
  const trace = entries.filter(e => e.customType === "admission.trace").map(e => e.data);
  for (const id of ["veto", "spawn-veto"]) {
    assert.deepEqual(trace.filter(e => e.id === id && e.step !== "assistant").map(e => e.step), ["call", "end"]);
    assert.equal(run.events.find(e => e.type === "tool_execution_end" && e.toolCallId === id)?.isError, true);
    const receipt = entries.find(e => e.message?.toolCallId === id).message;
    assert.equal(receipt.isError, isError);
  }
  assert.deepEqual({
    childStarted: trace.some(e => e.step === "unexpected-child"),
    cursors: trace.filter(e => e.step === "commit").map(e => e.id),
  }, { childStarted: false, cursors: ["1.1", "1.1", "1.1", "1.1", "1.1", "1", "1", "1"] });
  assert.equal(entries.some(e => e.customType === "spine.fault.v1"), false);
  const requests = (await f.records()).filter(r => request(r, "parent"));
  const afterVeto = JSON.parse(requests[4].transcript);
  assert.ok(afterVeto.some(m => m.role === "toolResult" && m.toolCallId === "in-branch"));
  assert.deepEqual(memories(afterVeto), []);
  assert.deepEqual(memories(JSON.parse(requests.at(-1).transcript)),
    ['<spine_memory node_id="1.1">\nvalid-close-memory\n</spine_memory>']);
});

test("real Pi: response-wide control admission, sequential fallback and nested tool isolation", {timeout: 30000}, async t => {
  const f = await fixture(t);
  const open = id => call(id, "spine_open", { goal: id });
  const next = id => call(id, "spine_next", { goal: id, memory: "done" });
  const close = id => call(id, "spine_close", { memory: "done" });
  const spawn = (id, peer = "beta") => call(id, "spine_spawn", {
    tasks: [{ summary: "alpha", prompt: "work a" }, { summary: peer, prompt: "work b" }],
  });
  // The second column names the only successful control, if any. The third
  // column is the actual projected cursor after the WASM sampling commit.
  const cases = [
    [[call("nested", "probe"), call("code", "codemode", {
      code: 'text([["spine_open","spine_close","spine_next","spine_spawn"].some(name => name in tools), await tools.ping({})].join(":"))',
    })], null, "1"],
    [[spawn("s1"), open("o1"), call("p1", "ping")], "o1", "1.1"],
    [[next("n1"), spawn("s2")], "n1", "1.2"],
    [[spawn("s3"), close("c1")], null, "1.2"],
    [[close("c2"), call("p2", "ping")], null, "1.2"],
    [[spawn("s4"), spawn("s5")], null, "1.2"],
    [[spawn("s6", " alpha ")], null, "1.2"],
    [[spawn("spawn-veto")], null, "1.2"],
    [[call("invalid", "spine_open"), call("blank", "spine_open", { goal: " " }), open("o2")], "o2", "1.2.1"],
    [[open("veto"), next("n2")], "n2", "1.2.2"],
    [[open("failed"), open("o3")], "o3", "1.2.2.1"],
    [[open("denied"), next("n3")], "n3", "1.2.2.2"],
    [[close("mixed-close"), open("o4"), open("blocked")], "o4", "1.2.2.2.1"],
    [[close("c3")], "c3", "1.2.2.2"],
    [[spawn("edited-spawn"), open("added-open")], "added-open", "1.2.2.2.2"],
    [[close("edited-close"), call("added-ping", "ping")], null, "1.2.2.2.2"],
  ];
  // A later message_end extension adds these calls after Spine's handler.
  await writeFile(f.gate, JSON.stringify(cases.map(([calls]) => calls.filter(c => !c.id.startsWith("added-")))));
  const run = f.launch("matrix", { extensions: [admission, "builtin:codemode"], args: ["--tools", "+codemode"] });
  run.send({id:"start", type:"prompt", message:"start"});
  await run.until(() => run.events.some(e => e.type === "agent_end"));
  const entries = await f.entries();
  const trace = entries.filter(e => e.customType === "admission.trace").map(e => e.data);
  const executions = entries.filter(e => e.data?.record?.type === "sampling_commit")
    .map(e => e.data.record.record.executions.map(x => x.origin.execution_ref));
  const results = entries.filter(e => e.message?.role === "toolResult").map(e => e.message);
  const byId = id => results.find(m => m.toolCallId === id);
  assert.deepEqual(entries.filter(e => e.customType === "spine.fault.v1"), [], run.stderr());
  assert.deepEqual(trace.filter(e => e.step === "unexpected-child"), []);
  assert.deepEqual(executions, [...cases.map(([,id]) => id ? [id] : []), []]);
  assert.deepEqual(trace.filter(e => e.step === "commit").map(e => e.id),
    [...cases.map(([, , cursor]) => cursor), cases.at(-1)[2]]);
  assert.deepEqual(results.map(m => m.toolCallId), cases.flatMap(([calls]) => calls.map(c => c.id)));
  for (const [calls, winner] of cases) for (const { id, name } of calls) {
    assert.equal(byId(id).isError, name.startsWith("spine_") && id !== winner, JSON.stringify(byId(id)));
  }
  // Even a veto has a result message before the next candidate starts.
  const order = trace.map(({ step, id }) => step + ":" + id);
  const first = order.indexOf("assistant:veto,n2");
  assert.deepEqual(order.slice(first, first + 8), [
    "assistant:veto,n2", "call:veto", "end:veto", "call:n2",
    "execute:n2", "result:n2", "end:n2", "commit:1.2.2",
  ]);
  const steps = id => trace.filter(e => e.id === id && ["execute", "call", "result"].includes(e.step)).map(e => e.step);
  assert.deepEqual(steps("invalid"), []); // schema rejects before tool_call
  assert.deepEqual(steps("veto"), ["call"]);
  assert.deepEqual(steps("failed"), ["call", "execute", "result"]);
  for (const id of ["s1","s2","s3","s4","s5","s6","blank","blocked"]) assert.deepEqual(steps(id), []);
  assert.match(byId("s6").content[0].text, /unique|duplicate/i);
  for (const id of ["c1", "c2", "mixed-close", "edited-close"]) assert.match(byId(id).content[0].text, /only tool call/);
  const nested = byId("nested").details;
  for (const name of ["spine_open","spine_close","spine_next","spine_spawn"]) {
    assert.deepEqual(nested[name], {isError: true, text: `Tool ${name} not found`});
  }
  assert.deepEqual(nested.ping, {isError: false, text: "pong"});
  assert.match(byId("code").content.map(c => c.text).join(""), /false:pong/);
});
