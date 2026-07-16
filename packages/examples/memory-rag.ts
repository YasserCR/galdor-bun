/**
 * Retrieval-augmented memory, end to end and fully offline.
 *
 *   bun packages/examples/memory-rag.ts
 *
 * The pipeline mirrors a real RAG ingest + query, but every piece is local:
 *
 *   1. Chunk a document with the recursive chunker (`memory.Recursive`).
 *   2. Embed each chunk with the network-free `HashingEmbedder`.
 *   3. Persist the chunks in a SQLite store (`@galdor/memory-sqlite`, :memory:).
 *   4. Query it through a `Retriever`, which embeds the question and ranks
 *      chunks by cosine similarity — the same code path a production embedder
 *      and a pgvector/qdrant/s3vectors store would use.
 *
 * Swap the embedder for a provider one (e.g. `@galdor/provider-openai`'s
 * `newEmbedder`) and the store for any backend; nothing else changes.
 */

import type { Chunk, Document } from "@galdor/core/memory";
import { HashingEmbedder, Recursive, Retriever } from "@galdor/core/memory";
import { openSqlite } from "@galdor/memory-sqlite";

const doc: Document = {
  id: "andes",
  source: "notes/andes.txt",
  text:
    "Quito is the capital of Ecuador and sits high in the Andes. " +
    "Bogotá is the capital of Colombia, also in the Andes. " +
    "Lima, the capital of Peru, lies on the Pacific coast. " +
    "Gardening tips: water succulents sparingly and give them bright light.",
  metadata: { topic: "geography" },
};

// 1. Chunk the document into small, overlapping pieces.
const chunker = new Recursive(60, 10);
const pieces = chunker.chunk(doc);
// Chunkers leave the id empty for the Store to assign; give each a stable id.
const chunks: Chunk[] = pieces.map((c) => ({ ...c, id: `${doc.id}#${c.index}` }));

// 2. Embed every chunk (network-free, deterministic).
const embedder = new HashingEmbedder(256);
const vectors = await embedder.embed(chunks.map((c) => c.text));
chunks.forEach((c, i) => {
  c.embedding = vectors[i]!;
});

// 3. Persist them in a SQLite store.
const store = openSqlite(":memory:");
await store.add(chunks);
console.log(`ingested ${chunks.length} chunks from "${doc.source}"\n`);

// 4. Query through a Retriever (it embeds the text query for us).
const retriever = new Retriever({ store, embedder, defaultK: 2 });
for (const question of ["What is the capital of Ecuador?", "How do I care for succulents?"]) {
  const hits = await retriever.retrieve({ text: question });
  console.log(`Q: ${question}`);
  for (const hit of hits) {
    console.log(`  ${hit.score.toFixed(3)}  ${hit.chunk.text.trim()}`);
  }
  console.log();
}

await store.close();
