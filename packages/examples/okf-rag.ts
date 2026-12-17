/**
 * RAG over an Open Knowledge Format (OKF) bundle — BM25 and hybrid, offline.
 *
 * Run it:
 *
 *   bun packages/examples/okf-rag.ts                              # hybrid, default question
 *   bun packages/examples/okf-rag.ts --mode bm25 retention        # pure lexical
 *   bun packages/examples/okf-rag.ts --mode bm25 mrr_amount       # exact identifier match
 *   bun packages/examples/okf-rag.ts --mode hybrid how is recurring revenue measured
 *
 * What happens:
 *
 *   1. An OKF bundle (markdown + YAML frontmatter) is loaded and chunked
 *      concept-first by @galdor/memory-okf.
 *   2. --mode bm25: the concepts are queried lexically (SQLite/FTS5 BM25),
 *      which nails exact identifiers like `mrr_amount`.
 *   3. --mode hybrid: the same concepts are ALSO embedded (offline
 *      HashingEmbedder) into a vector store, and a HybridRetriever fuses the
 *      BM25 and dense rankings with RRF (k=60).
 *   4. The retrieved concepts are formatted into the prompt of a scripted
 *      provider, which "answers" from that context. Each hit shows its status
 *      and trust tier, read from the concept's OKF v0.3 lifecycle and
 *      verification frontmatter.
 *
 * Note: BM25 scores are corpus-relative. On this small bundle a term shared by
 * most concepts (e.g. "mrr") scores near zero — its IDF is tiny — while a
 * discriminative term ("retention") scores clearly. The ranking is what
 * matters; the hybrid mode's RRF scores are rank-based and always meaningful.
 *
 * The HashingEmbedder is a lexical stand-in — swap it for a provider-backed
 * embedder (`newEmbedder` from @galdor/provider-openai / -google) and the dense
 * side gains true semantic recall; the wiring stays identical.
 */

import { join } from "node:path";
import { HashingEmbedder, HybridRetriever, Retriever, type Searcher } from "@galdor/core/memory";
import { messageText, userMessage } from "@galdor/core/schema";
import { TestProvider } from "@galdor/core/testprovider";
import { chunkConcepts, load, MetaConceptID, MetaStatus, MetaTitle, MetaTrust, MetaType, newStore } from "@galdor/memory-okf";
import { openSqlite } from "@galdor/memory-sqlite";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const mode = flag("mode", "hybrid");
const k = Number(flag("k", "3"));
const question =
  argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")).join(" ") || "how is recurring revenue measured";

// 1. Load + chunk the bundle concept-first.
const bundle = join(import.meta.dirname, "okf-bundle");
const { documents, warnings } = load(bundle);
for (const w of warnings) console.warn(`warning: ${w}`);
const chunks = chunkConcepts(documents);
console.log(`loaded ${documents.length} concepts → ${chunks.length} chunks from ${bundle}\n`);

// 2. The BM25 (lexical) source: the OKF store itself.
const bm25 = await newStore(chunks);

// 3. Pick the retrieval source for the requested mode.
let source: Searcher;
let vectorStore: ReturnType<typeof openSqlite> | undefined;
if (mode === "bm25") {
  source = bm25;
} else if (mode === "hybrid") {
  // The dense side: embed the same chunks into a vector store, then fuse the
  // two rankings with RRF. Neither source knows about the other.
  const embedder = new HashingEmbedder(256);
  const vectors = await embedder.embed(chunks.map((c) => c.text));
  vectorStore = openSqlite(":memory:");
  await vectorStore.add(chunks.map((c, i) => ({ ...c, embedding: vectors[i]! })));
  source = new HybridRetriever({ sources: [bm25, new Retriever({ store: vectorStore, embedder })] });
} else {
  console.error(`unknown --mode ${JSON.stringify(mode)} (want bm25 | hybrid)`);
  process.exit(64);
}

// 4. Retrieve the context.
const hits = await source.retrieve({ text: question, k });
console.log(`=== ${mode} · "${question}" ===`);
for (const h of hits) {
  const m = h.chunk.metadata ?? {};
  console.log(`  ${h.score.toFixed(4)}  ${m[MetaConceptID]} (${m[MetaType]}, ${m[MetaStatus]}, ${m[MetaTrust]}) — ${m[MetaTitle]}`);
}
console.log();

// 5. Feed the retrieved concepts to the model as context. The provider is
//    scripted so this runs offline; swap it for a real one and the RAG is live.
const context = hits.map((h) => `## ${h.chunk.metadata?.[MetaTitle]}\n${h.chunk.text}`).join("\n\n");
const provider = new TestProvider({
  responses: [`(respuesta basada en ${hits.length} concepto(s): ${hits.map((h) => h.chunk.metadata?.[MetaTitle]).join(", ")})`],
});
const answer = await provider.generate({
  model: "demo",
  messages: [userMessage(`Answer using only this context:\n\n${context}\n\nQuestion: ${question}`)],
});
console.log("=== answer ===");
console.log(messageText(answer.message));

await bm25.close();
await vectorStore?.close();
