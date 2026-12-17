import { assert, assertEquals, assertStringIncludes, assertThrows, TEST_ACCOUNT_ROW } from "./testing.ts";
import { routeFromRow, setRoutes } from "./config.ts";
import {
  fingerprint,
  type LotusPostRow,
  LotusValidationError,
  type NormalizedPost,
  normalizeLotusPost,
  parseCanvaPages,
  planReschedule,
  ScheduleBlockedError,
  scheduledAtFromSaoPaulo,
} from "./rules.ts";

const NOW = new Date("2026-11-27T12:00:00Z");

// Contas de teste: "marca" (IG + FB, Shorts, colaboradores) e "simples" (só IG, sem extras).
setRoutes([
  routeFromRow(TEST_ACCOUNT_ROW),
  routeFromRow({
    ...TEST_ACCOUNT_ROW,
    id: 7,
    account_key: "simples",
    label: "Simples",
    feed_channels: ["instagram"],
    youtube_shorts: false,
    reel_cover: false,
    collaborators_enabled: false,
  }),
]);

function row(extra: Partial<LotusPostRow> = {}): LotusPostRow {
  return {
    id: 4242,
    account_key: "marca",
    title: "Post",
    caption: "Legenda do post",
    publication_type: "reel",
    scheduled_at: "2026-11-28T14:30:00-03:00",
    canva_url: "https://www.canva.com/design/DAFabc123/view",
    canva_pages: [1],
    reel_cover_page: null,
    media_urls: null,
    youtube_title: null,
    collaborators: null,
    ...extra,
  };
}

function basePost(extra: Partial<NormalizedPost> = {}): NormalizedPost {
  return { ...normalizeLotusPost(row(), NOW), ...extra };
}

Deno.test("post do Canva: conta, canais e horário em UTC", () => {
  const p = normalizeLotusPost(row(), NOW);
  assertEquals(p.projectId, 96);
  assertEquals(p.scheduledAt, "2026-11-28T17:30:00.000Z");
  assertEquals(p.requiredChannels, ["instagram", "facebook"]);
  assertEquals(p.canvaDesignId, "DAFabc123");
  assertEquals(p.mediaUrls, []);
});

Deno.test("Reel com título vira YouTube Shorts só se a conta permitir", () => {
  assertEquals(normalizeLotusPost(row({ youtube_title: "Meu short" }), NOW).requiredChannels, ["instagram", "facebook", "youtube"]);
  assertEquals(normalizeLotusPost(row({ account_key: "simples", youtube_title: "Meu short" }), NOW).requiredChannels, ["instagram"]);
});

Deno.test("Reel de teste usa a capa do Canva e agenda só o Instagram", () => {
  const post = normalizeLotusPost(row({ publication_type: "reel_teste", reel_cover_page: 2 }), NOW);
  assertEquals(post.publicationType, "reel_teste");
  assertEquals(post.requiredChannels, ["instagram"]);
  assertEquals(post.reelCoverPage, 2);
  assertThrows(
    () => normalizeLotusPost(row({ publication_type: "reel_teste", youtube_title: "Short" }), NOW),
    LotusValidationError,
    "exclusivo do Instagram",
  );
});

Deno.test("sem Canva: aceita URLs https e exige quantidade certa", () => {
  const p = normalizeLotusPost(row({ publication_type: "imagem", canva_url: null, media_urls: ["https://x.test/a.jpg"] }), NOW);
  assertEquals(p.mediaUrls, ["https://x.test/a.jpg"]);
  assertEquals(p.canvaDesignId, "");
  assertThrows(() => normalizeLotusPost(row({ canva_url: null, media_urls: ["http://x.test/a.jpg"] }), NOW), LotusValidationError, "https");
  assertThrows(() => normalizeLotusPost(row({ publication_type: "imagem", canva_url: null, media_urls: ["https://a", "https://b"] }), NOW), LotusValidationError);
  assertThrows(() => normalizeLotusPost(row({ canva_url: null, media_urls: [] }), NOW), LotusValidationError, "Canva");
});

Deno.test("carrossel exige de 2 a 10 mídias", () => {
  const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://x.test/${i}.jpg`);
  assertEquals(normalizeLotusPost(row({ publication_type: "carrossel", canva_url: null, media_urls: urls(3) }), NOW).mediaUrls.length, 3);
  assertThrows(() => normalizeLotusPost(row({ publication_type: "carrossel", canva_url: null, media_urls: urls(1) }), NOW), LotusValidationError);
  assertThrows(() => normalizeLotusPost(row({ publication_type: "carrossel", canva_url: null, media_urls: urls(11) }), NOW), LotusValidationError);
});

Deno.test("legenda obrigatória fora de Stories, opcional em Stories", () => {
  assertThrows(() => normalizeLotusPost(row({ caption: "  " }), NOW), LotusValidationError, "legenda");
  assertEquals(normalizeLotusPost(row({ publication_type: "story_imagem", caption: null }), NOW).caption, "");
});

Deno.test("Stories vão só para o Instagram", () => {
  assertEquals(normalizeLotusPost(row({ publication_type: "story_video" }), NOW).requiredChannels, ["instagram"]);
});

Deno.test("colaboradores: conta que permite recebe convite; outra recebe marcação", () => {
  const c = normalizeLotusPost(row({ collaborators: ["@a", "@b"] }), NOW);
  assertEquals(c.collaborators, ["a", "b"]);
  const t = normalizeLotusPost(row({ account_key: "simples", collaborators: ["@a"] }), NOW);
  assertEquals(t.collaborators, []);
  assertEquals(t.userTags.map((u) => u.username), ["a"]);
  assertThrows(() => normalizeLotusPost(row({ collaborators: ["a", "b", "c", "d"] }), NOW), LotusValidationError, "3");
});

Deno.test("capa de Reel: só Reel do Canva e só se a conta permitir", () => {
  assertEquals(normalizeLotusPost(row({ reel_cover_page: 2 }), NOW).reelCoverPage, 2);
  assertThrows(() => normalizeLotusPost(row({ account_key: "simples", reel_cover_page: 2 }), NOW), LotusValidationError, "capa");
  assertThrows(() => normalizeLotusPost(row({ publication_type: "imagem", reel_cover_page: 2 }), NOW), LotusValidationError);
});

Deno.test("conta inexistente e data muito antiga são rejeitadas", () => {
  assertThrows(() => normalizeLotusPost(row({ account_key: "x_y" }), NOW), LotusValidationError, "x_y");
  assertThrows(() => normalizeLotusPost(row({ scheduled_at: "2026-11-20T10:00:00Z" }), NOW), LotusValidationError, "24 h");
});

Deno.test("impressão digital muda com as mídias", () => {
  const a = normalizeLotusPost(row({ publication_type: "imagem", canva_url: null, media_urls: ["https://x.test/a.jpg"] }), NOW);
  const b = normalizeLotusPost(row({ publication_type: "imagem", canva_url: null, media_urls: ["https://x.test/b.jpg"] }), NOW);
  assert(a.contentFingerprint !== b.contentFingerprint);
  assertStringIncludes(typeof a.contentFingerprint, "string");
});

Deno.test("São Paulo fixo UTC-03:00 vira ISO Z", () => {
  assertEquals(scheduledAtFromSaoPaulo("2026-12-01", "14:30", NOW), "2026-12-01T17:30:00.000Z");
});

Deno.test("data mais de 24 h no passado é rejeitada", () => {
  assertThrows(
    () => scheduledAtFromSaoPaulo("2026-11-20", "10:00", NOW),
    LotusValidationError,
    "passado",
  );
});

Deno.test("horário malformado é rejeitado", () => {
  assertThrows(() => scheduledAtFromSaoPaulo("2026-12-01", "25:00", NOW), LotusValidationError);
  assertThrows(() => scheduledAtFromSaoPaulo("2026-12-01", "9h", NOW), LotusValidationError);
});

Deno.test("parseCanvaPages aceita número, lista e intervalo", () => {
  assertEquals(parseCanvaPages("3"), [3]);
  assertEquals(parseCanvaPages("1,2,3"), [1, 2, 3]);
  assertEquals(parseCanvaPages("1-3, 5"), [1, 2, 3, 5]);
});

Deno.test("parseCanvaPages rejeita intervalo acima de 50 e texto inválido", () => {
  assertThrows(() => parseCanvaPages("1-60"), LotusValidationError);
  assertThrows(() => parseCanvaPages("abc"), LotusValidationError);
});

Deno.test("fingerprint é FNV-1a estável (valor conhecido)", () => {
  // FNV-1a 32 bits de "a" = 0xe40c292c
  assertEquals(fingerprint("a"), "e40c292c");
});

// --- Reagendamento -----------------------------------------------------------

Deno.test("reagendamento bloqueia se algum canal estiver publishing", () => {
  const post = basePost();
  assertThrows(
    () => planReschedule({ platform_results: { instagram: { status: "publishing" } } }, post),
    ScheduleBlockedError,
    "instagram",
  );
});

Deno.test("reagendamento mantém canais já publicados e descarta os demais", () => {
  const post = basePost();
  const plan = planReschedule({
    content_fingerprint: post.contentFingerprint,
    platform_results: {
      instagram: { status: "published", external_id: "ig1" },
      facebook: { status: "failed" },
    },
  }, post);
  assertEquals(plan.platformResults, { instagram: { status: "published", external_id: "ig1" } });
  assertEquals(plan.keptChannels, ["instagram"]);
  assertEquals(plan.forceRepost, false);
});

Deno.test("[REPOST] com número novo limpa a memória de canais", () => {
  const post = basePost({ repostNumber: 2 });
  const plan = planReschedule({
    repost_number: 1,
    platform_results: { instagram: { status: "published" } },
  }, post);
  assertEquals(plan.platformResults, {});
  assertEquals(plan.forceRepost, true);
});

Deno.test("sem agendamento anterior, nada é mantido", () => {
  const plan = planReschedule(undefined, basePost());
  assertEquals(plan.platformResults, {});
  assertEquals(plan.forceRepost, false);
});

