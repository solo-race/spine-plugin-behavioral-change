export default function(pi) {
  pi.registerCommand("review-reload", { handler: (_args, ctx) => ctx.reload() });
  pi.on("turn_end", event => {
    if (!event.message.content?.some(part => part.type==="toolCall" && part.name==="spine_spawn")) return;
    return {entries:[...event.entries,
      {type:"custom",customType:"review.receipt",data:{ticket:"non-model-receipt"}},
      {type:"custom_message",customType:"review.message",content:"VISIBLE_REVIEW_MESSAGE",display:true,details:{ticket:"visible"}},
    ]};
  });
}
