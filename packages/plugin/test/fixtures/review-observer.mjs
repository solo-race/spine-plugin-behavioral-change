import { createPiExtension } from "../../dist/pi/extension.js";
import { existsSync, writeFileSync, readFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export default function(pi) {
  const scenario=process.env.SPINE_REVIEW_SCENARIO;
  if(scenario==="admission-parent" && process.argv.includes("--spine-child=true") && process.argv.at(-1).includes("You are: alpha")) {
    pi.on("session_start",async()=>{
      const identity=JSON.parse(process.argv.find(arg=>arg.startsWith("--spine-budget=")).slice("--spine-budget=".length));
      const lock=join(identity.directory,"lock");
      for(let i=0;;i++){
        try { mkdirSync(lock); break; }
        catch(error){if(error.code!=="EEXIST"||i>=100)throw error;await new Promise(resolve=>setTimeout(resolve,10));}
      }
      try {
        const target=join(identity.directory,"ledger.json");
        const ledger=JSON.parse(readFileSync(target,"utf8"));
        ledger.slots=ledger.slots.filter(s=>s!==identity.slot);
        delete ledger.pids[identity.slot];
        writeFileSync(join(lock,"test-ledger.json"),JSON.stringify(ledger));
        renameSync(join(lock,"test-ledger.json"),target);
      }finally{rmSync(lock,{recursive:true,force:true});}
    });
  }
  createPiExtension({
    async onSamplingCommit({entries}) {
      if (!scenario?.startsWith("observer") || process.argv.includes("--spine-child=true") || !entries.some(e => e.customType==="spine.spawn.status.v1")) return;
      writeFileSync(process.env.SPINE_REVIEW_OBSERVER, "blocked");
      const end=Date.now()+20000;
      while (!existsSync(process.env.SPINE_REVIEW_GATE)) {
        if (Date.now()>=end) throw new Error("fixture observer timed out");
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      if(scenario==="observer-throw") throw new Error("fixture observer rejected");
    },
  })(pi);
}
