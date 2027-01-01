import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export default function(pi) {
  let requests = 0;
  const scenario = process.env.SPINE_REVIEW_SCENARIO ?? "normal";
  const child = process.argv.includes("--spine-child=true");
  const budgetFlag = process.argv.find(arg => arg.startsWith("--spine-budget="));
  const budget = budgetFlag ? JSON.parse(budgetFlag.slice("--spine-budget=".length)) : null;
  pi.registerProvider("spine-review-fixture", {
    baseUrl: "http://127.0.0.1:1", apiKey: "fixture-not-a-real-credential", api: "spine-review-fixture-api",
    models:[{id:"fixture",name:"Offline review fixture",reasoning:false,input:["text"],contextWindow:100000,maxTokens:1000,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const transcript = JSON.stringify(context.messages);
      const id = child ? (process.argv.at(-1).includes("You are: alpha") ? "alpha" : "beta") : "parent";
      ++requests;
      const log = point => appendFileSync(process.env.SPINE_REVIEW_LOG,
        JSON.stringify({id,point,requests,pid:process.pid,budget,transcript})+"\n");
      log("request");
      void (async () => {
        if (child && scenario !== "admission") {
          const ms = scenario === "restart" ? (id === "alpha" ? 100 : 5000)
            : scenario.startsWith("observer") ? 7000 : id === "alpha" ? 950 : 500;
          await delay(ms);
          if (scenario === "cleanup" && id === "beta") {
            // Reproduce a lock left by another process after both allocations.
            for(let i=0;i<100;i++) {
              const ledger=JSON.parse(readFileSync(join(budget.directory,"ledger.json"),"utf8"));
              if (Object.keys(ledger.pids).length >= 3) break;
              await delay(10);
            }
            mkdirSync(join(budget.directory,"lock"));
          }
        }
        const task = (id, summary = "alpha") => ({type:"toolCall",id,name:"spine_spawn",arguments:{tasks:[
          {summary,prompt:"return alpha"},{summary:"beta",prompt:"return beta"}]}});
        let content, stopReason;
        if (!child && (requests === 1 && scenario !== "resume" ||
            requests === 2 && ["duplicate-valid","duplicate-invalid","invalid","cleanup"].includes(scenario))) {
          if (scenario==="invalid" && requests===1) content=[task("invalid"," ")];
          else if (scenario==="duplicate-invalid" && requests===1) content=[task("first"),task("second"," ")];
          else if (scenario==="duplicate-valid" && requests===1) content=[task("first"),task("second")];
          else content=[task("spawn-"+requests)];
          stopReason="toolUse";
        } else if (scenario==="admission" && requests===1) {
          content=[{type:"toolCall",id:"ordinary",name:"bash",arguments:{command:`printf 'ran' > "${process.env.SPINE_REVIEW_MARKER}"`}}];
          stopReason="toolUse";
        } else {
          const text = child ? (scenario==="restart" && id==="alpha" ? "界".repeat(10923) : id+" memory") : "joined";
          content=[{type:"text",text}]; stopReason="stop";
        }
        const output={role:"assistant",content,provider:model.provider,model:model.id,api:model.api,
          usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason,timestamp:Date.now()};
        log("done"); stream.push({type:"done",reason:stopReason,message:output}); stream.end();
      })().catch(error => {
        const output={role:"assistant",content:[],provider:model.provider,model:model.id,api:model.api,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"error",errorMessage:String(error),timestamp:Date.now()};
        stream.push({type:"error",reason:"error",error:output}); stream.end();
      });
      return stream;
    },
  });
}
