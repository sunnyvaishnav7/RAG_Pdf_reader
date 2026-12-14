const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
    extractPdfPages,
    findTopChunksLocally,
    splitPagesIntoChunks,
} = require("./pdf-document");

test("chunks retain page numbers and unique chunk IDs", () => {
    const chunks = splitPagesIntoChunks([
        { pageNumber: 2, text: "A useful paragraph with enough text to become a chunk." },
        { pageNumber: 5, text: "Another useful paragraph with enough text to become a chunk." },
    ]);

    assert.deepEqual(chunks.map((chunk) => chunk.pageNumber), [2, 5]);
    assert.deepEqual(chunks.map((chunk) => chunk.chunkId), [0, 1]);
});

test("long page text is split into overlapping chunks", () => {
    const text = "word ".repeat(600);
    const chunks = splitPagesIntoChunks([{ pageNumber: 1, text }]);

    assert.ok(chunks.length > 1);
    assert.ok(chunks[1].text.includes(chunks[0].text.slice(-80)));
    assert.ok(chunks.every((chunk) => chunk.pageNumber === 1));
});

test("local retrieval returns the highest scoring chunks first", () => {
    const chunks = [
        { text: "less relevant", embedding: [0, 1] },
        { text: "most relevant", embedding: [1, 0] },
        { text: "also relevant", embedding: [0.8, 0.2] },
    ];

    const results = findTopChunksLocally([1, 0], chunks, 2);

    assert.deepEqual(results.map((chunk) => chunk.text), [
        "most relevant",
        "also relevant",
    ]);
});

test("pages without readable text produce no text chunks", () => {
    assert.deepEqual(splitPagesIntoChunks([{ pageNumber: 1, text: "   " }]), []);
});

test("PDF extraction preserves page numbers for citations", async () => {
    const fixturePath = path.join(
        __dirname,
        "node_modules",
        "pdf-parse",
        "test",
        "data",
        "01-valid.pdf",
    );
    const { pageCount, pages } = await extractPdfPages(fixturePath);

    assert.equal(pages.length, pageCount);
    assert.deepEqual(
        pages.map((page) => page.pageNumber),
        Array.from({ length: pageCount }, (_, index) => index + 1),
    );
});
