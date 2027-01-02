import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export default function(pi) {
  let requests = 0;
  const scenario = process.env.SPINE_REVIEW_SCENARIO ?? "normal";
  const child = scenario === "admission" || process.argv.includes("--spine-child=true");
  const budgetFlag = process.argv.find(arg => arg.startsWith("--spine-budget="));
  const budget = budgetFlag ? JSON.parse(budgetFlag.slice("--spine-budget=".length)) : null;
  const session = process.argv[process.argv.indexOf("--session") + 1];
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
        JSON.stringify({id,point,requests,pid:process.pid,budget,session,transcript})+"\n");
      log("request");
      void (async () => {
        if (child && scenario.startsWith("observer-unicode-")) {
          const n = Number(scenario.split("-").at(-1)) + (id === "alpha" ? 0 : 1);
          // The fixture's error handler passes String(error) to Pi verbatim.
          throw n === 4095 ? " ".repeat(4096) + "more" : "x".repeat(n) + "🧪more";
        }
        if (child && scenario === "cleanup") {
          // The test installs the stale lock only after both children have
          // claimed their slots. Neither child may finish before that point.
          const deadline = Date.now() + 20000;
          while (!existsSync(process.env.SPINE_REVIEW_GATE)) {
            if (Date.now() >= deadline) throw new Error("cleanup fault lock was not installed");
            await delay(10);
          }
        } else if (child && scenario !== "admission") {
          const ms = scenario === "restart" ? (id === "alpha" ? 100 : 5000)
            : scenario.startsWith("observer") ? 7000 : id === "alpha" ? 950 : 500;
          await delay(ms);
        }
        const task = (id, summary = "alpha") => ({type:"toolCall",id,name:"spine_spawn",arguments:{tasks:[
          {summary,prompt:"return alpha"},{summary:"beta",prompt:"return beta"}]}});
        let content, stopReason;
        if (!child && scenario === "matrix") {
          const calls = JSON.parse(readFileSync(process.env.SPINE_REVIEW_GATE, "utf8"))[requests - 1];
          content = calls ?? [{ type: "text", text: "done" }];
          stopReason = calls ? "toolUse" : "stop";
        } else if (!child && (requests === 1 && scenario !== "resume" ||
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
