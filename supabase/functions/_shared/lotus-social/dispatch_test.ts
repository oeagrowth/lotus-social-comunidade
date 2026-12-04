import {
  channelsToCall,
  disabledReason,
  isDispatchChannel,
  planTask,
  PUBLISHER_FOR,
  publishableChannels,
} from "./dispatch.ts";
import { assert, assertEquals } from "./testing.ts";

Deno.test("isDispatchChannel aceita só os três canais do dispatcher", () => {
  assert(isDispatchChannel("instagram"));
  assert(isDispatchChannel("youtube"));
  assertEquals(isDispatchChannel("linkedin_company"), false);
  assertEquals(isDispatchChannel(undefined), false);
});

Deno.test("publishableChannels: sem duplicata, ordem fixa, descarta o que não é do dispatcher", () => {
  assertEquals(publishableChannels(["youtube", "instagram", "instagram", "x", "facebook"]), [
    "instagram",
    "facebook",
    "youtube",
  ]);
  assertEquals(publishableChannels("bad"), []);
});

Deno.test("PUBLISHER_FOR aponta cada canal ao publicador certo", () => {
  assertEquals(PUBLISHER_FOR.instagram, "lotus-publish-meta");
  assertEquals(PUBLISHER_FOR.facebook, "lotus-publish-meta");
  assertEquals(PUBLISHER_FOR.youtube, "lotus-publish-youtube");
});

Deno.test("disabledReason: LinkedIn sem publicador, demais livres", () => {
  assert(disabledReason("marca", "linkedin_company")?.includes("LinkedIn"));
  assertEquals(disabledReason("marca", "instagram"), null);
  assertEquals(disabledReason("marca", "facebook"), null);
});

Deno.test("planTask marca publicado e exclui do envio; LinkedIn fica fora do plano", () => {
  const plan = planTask(7, {
    account_key: "marca",
    required_channels: ["linkedin_company", "instagram", "facebook", "youtube"],
    platform_results: { facebook: { status: "published" } },
  });
  assertEquals(plan.accountKey, "marca");
  assertEquals(plan.channels.map((c) => [c.channel, c.alreadyPublished]), [
    ["instagram", false],
    ["facebook", true],
    ["youtube", false],
  ]);
  assertEquals(channelsToCall(plan).map((c) => c.channel), ["instagram", "youtube"]);
});
