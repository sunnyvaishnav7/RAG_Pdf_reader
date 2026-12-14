const fs = require("fs");
const pdfParse = require("pdf-parse");

const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 180;
const MAX_PDF_CHUNKS = 200;

async function extractPdfPages(filePath) {
    const dataBuffer = fs.readFileSync(filePath);
    const pages = [];

    const pdfData = await pdfParse(dataBuffer, {
        pagerender: async (pageData) => {
            const textContent = await pageData.getTextContent({
                normalizeWhitespace: true,
                disableCombineTextItems: false,
            });
            const text = textContent.items
                .map((item) => typeof item.str === "string" ? item.str : "")
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();

            pages.push({
                pageNumber: pageData.pageNumber || pages.length + 1,
                text,
            });

            return text;
        },
    });

    return {
        dataBuffer,
        pageCount: pdfData.numpages,
        pages: pages.sort((pageA, pageB) => pageA.pageNumber - pageB.pageNumber),
    };
}

function splitPagesIntoChunks(pages) {
    const chunks = [];

    for (const page of pages) {
        const text = page.text.replace(/\s+/g, " ").trim();
        let start = 0;

        while (start < text.length) {
            let end = Math.min(start + CHUNK_SIZE, text.length);
            if (end < text.length) {
                const wordBoundary = text.lastIndexOf(" ", end);
                if (wordBoundary > start + CHUNK_SIZE * 0.7) {
                    end = wordBoundary;
                }
            }

            const chunkText = text.slice(start, end).trim();
            if (chunkText.length >= 20) {
                chunks.push({
                    chunkId: chunks.length,
                    pageNumber: page.pageNumber,
                    text: chunkText,
                });
            }

            if (end >= text.length) {
                break;
            }
            start = Math.max(start + 1, end - CHUNK_OVERLAP);
        }
    }

    if (chunks.length > MAX_PDF_CHUNKS) {
        throw new Error("PDF_TOO_LARGE_TO_INDEX");
    }

    return chunks;
}

function cosineSimilarity(vectorA, vectorB) {
    if (vectorA.length !== vectorB.length) {
        return -1;
    }

    let dotProduct = 0;
    let magnitudeA = 0;
    let magnitudeB = 0;

    for (let index = 0; index < vectorA.length; index += 1) {
        dotProduct += vectorA[index] * vectorB[index];
        magnitudeA += vectorA[index] * vectorA[index];
        magnitudeB += vectorB[index] * vectorB[index];
    }

    if (magnitudeA === 0 || magnitudeB === 0) {
        return -1;
    }

    return dotProduct / (Math.sqrt(magnitudeA) * Math.sqrt(magnitudeB));
}

function findTopChunksLocally(queryEmbedding, chunks, limit = 5) {
    return chunks
        .map((chunk) => ({
            chunk,
            score: cosineSimilarity(queryEmbedding, chunk.embedding),
        }))
        .sort((itemA, itemB) => itemB.score - itemA.score)
        .slice(0, limit)
        .map((item) => item.chunk);
}

module.exports = {
    cosineSimilarity,
    extractPdfPages,
    findTopChunksLocally,
    splitPagesIntoChunks,
};
