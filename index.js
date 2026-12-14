const express = require("express");
const multer = require("multer");
const pdfParse = require("pdf-parse");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");
const { QdrantClient } = require("@qdrant/qdrant-js");

require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const COLLECTION_NAME = "pdf-docs";
const UPLOAD_DIRECTORY = path.join(__dirname, "uploads");
const MAX_PDF_CHUNKS = 20;

// Allow the local React app to call the Express API from supported Vite addresses.
app.use((req, res, next) => {
    const allowedOrigins = [
        process.env.FRONTEND_URL,
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ].filter(Boolean);
    const origin = req.headers.origin;

    if (origin && allowedOrigins.includes(origin)) {
        res.header("Access-Control-Allow-Origin", origin);
    }

    res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }

    next();
});

// Keep the API keys and service configuration outside application code.
const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
});

const qdrant = process.env.QDRANT_URL
    ? new QdrantClient({
        url: process.env.QDRANT_URL,
        apiKey: process.env.QDRANT_API_KEY || undefined,
    })
    : null;

// Make sure Multer has a real directory to write uploaded PDF files into.
fs.mkdirSync(UPLOAD_DIRECTORY, { recursive: true });

const upload = multer({
    storage: multer.diskStorage({
        destination: UPLOAD_DIRECTORY,
        filename: (req, file, callback) => {
            const uniqueName = `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname)}`;
            callback(null, uniqueName);
        },
    }),
    limits: {
        fileSize: 10 * 1024 * 1024,
    },
    fileFilter: (req, file, callback) => {
        if (file.mimetype !== "application/pdf") {
            return callback(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "pdf"));
        }
        callback(null, true);
    },
});

/**
 * Safely removes an uploaded temporary file after processing.
 */
function deleteUploadedFile(filePath) {
    if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
    }
}

/**
 * Converts text into a Gemini vector embedding.
 * Embeddings for one PDF must all use the same model and return the same size.
 */
async function createEmbedding(text) {
    const response = await ai.models.embedContent({
        model: process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001",
        contents: text,
    });

    const embedding = response.embeddings?.[0]?.values;
    if (!Array.isArray(embedding) || embedding.length === 0) {
        throw new Error("Gemini did not return an embedding");
    }

    return embedding;
}

/**
 * Creates the vector collection using the embedding size returned by Gemini.
 * Existing collections are left unchanged.
 */
async function ensureCollection(vectorSize) {
    if (!qdrant) {
        throw new Error("QDRANT_URL is not configured");
    }

    const { collections } = await qdrant.getCollections();
    const alreadyExists = collections.some(
        (collection) => collection.name === COLLECTION_NAME,
    );

    if (!alreadyExists) {
        await qdrant.createCollection(COLLECTION_NAME, {
            vectors: {
                size: vectorSize,
                distance: "Cosine",
            },
        });
    }
}

/**
 * Splits PDF text into useful, searchable sections.
 * Short fragments are removed to avoid adding noise to the vector search.
 */
function splitTextIntoChunks(text) {
    return text
        .replace(/\r\n/g, "\n")
        .split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z])/)
        .map((chunk) => chunk.replace(/\s+/g, " ").trim())
        .filter((chunk) => chunk.length >= 20)
        .slice(0, MAX_PDF_CHUNKS);
}

/**
 * Measures similarity between two vectors.
 * A higher cosine score means that the chunks are more closely related.
 */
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

/**
 * Finds the best matching PDF chunk without depending on a vector database.
 * This is used as a fallback when Qdrant is not configured.
 */
function findBestChunkLocally(questionEmbedding, chunkEmbeddings) {
    let bestChunk = null;
    let bestScore = -Infinity;

    for (const item of chunkEmbeddings) {
        const score = cosineSimilarity(questionEmbedding, item.embedding);
        if (score > bestScore) {
            bestChunk = item.text;
            bestScore = score;
        }
    }

    return bestChunk;
}

/**
 * Stores PDF chunks in Qdrant and retrieves the chunk most relevant to the question.
 * The local similarity function is used only when Qdrant is unavailable.
 */
async function findRelevantChunk(questionEmbedding, chunkEmbeddings) {
    if (!qdrant) {
        return findBestChunkLocally(questionEmbedding, chunkEmbeddings);
    }

    await ensureCollection(questionEmbedding.length);

    const points = chunkEmbeddings.map((item) => ({
        id: crypto.randomUUID(),
        vector: item.embedding,
        payload: {
            text: item.text,
        },
    }));

    await qdrant.upsert(COLLECTION_NAME, {
        points,
        wait: true,
    });

    const searchResults = await qdrant.search(COLLECTION_NAME, {
        vector: questionEmbedding,
        limit: 1,
        with_payload: true,
    });

    return searchResults[0]?.payload?.text || findBestChunkLocally(questionEmbedding, chunkEmbeddings);
}

/**
 * Reads PDF text and validates that the document contains usable content.
 */
async function readPdfText(filePath) {
    const dataBuffer = fs.readFileSync(filePath);
    const pdfData = await pdfParse(dataBuffer);
    const text = pdfData.text?.trim();

    if (!text) {
        throw new Error("NO_READABLE_TEXT");
    }

    return text;
}

/**
 * Generates a plain-text answer from the Gemini model using the relevant PDF context.
 */
async function generateAnswer(question, context) {
    const response = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        contents: [
            "Answer the user's question using only the PDF context below.",
            "If the answer is not present in the context, say that it is not found.",
            `PDF context:\n${context}`,
            `Question:\n${question}`,
        ].join("\n\n"),
    });

    return response.text?.trim() || "No answer was generated.";
}

/**
 * GET / - Returns a simple health-check response.
 */
app.get("/", (req, res) => {
    res.status(200).json({
        status: "ok",
        message: "PDF chat server is running",
    });
});

/**
 * GET /create-collection - Creates the PDF vector collection in Qdrant.
 * This endpoint requires QDRANT_URL and creates the collection with a known vector size.
 */
app.get("/create-collection", async (req, res) => {
    try {
        if (!qdrant) {
            return res.status(503).json({
                error: "QDRANT_URL is not configured",
            });
        }

        const vectorSize = Number(process.env.EMBEDDING_DIMENSION) || 3072;
        await ensureCollection(vectorSize);

        return res.status(200).json({
            message: "Collection is ready",
            collection: COLLECTION_NAME,
        });
    } catch (error) {
        console.error("Failed to create Qdrant collection:", error);
        return res.status(500).json({
            error: "Failed to create the collection",
        });
    }
});

/**
 * POST /upload - Uploads a PDF, creates embeddings, finds relevant context,
 * and asks Gemini to answer the supplied question.
 *
 * Multipart fields:
 * - pdf: PDF file
 * - question: Optional question; defaults to "Summarize this PDF."
 */
app.post("/upload", upload.single("pdf"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                error: "No PDF file was uploaded",
            });
        }

        if (!process.env.GEMINI_API_KEY) {
            return res.status(500).json({
                error: "GEMINI_API_KEY is not configured",
            });
        }

        const question = typeof req.body.question === "string"
            ? req.body.question.trim()
            : "";
        const promptQuestion = question || "Summarize this PDF.";

        const text = await readPdfText(req.file.path);
        const chunks = splitTextIntoChunks(text);

        if (chunks.length === 0) {
            return res.status(422).json({
                error: "The PDF does not contain enough readable text",
            });
        }

        const chunkEmbeddings = [];
        for (const chunk of chunks) {
            const embedding = await createEmbedding(chunk);
            chunkEmbeddings.push({
                text: chunk,
                embedding,
            });
        }

        const questionEmbedding = await createEmbedding(promptQuestion);
        const relevantChunk = await findRelevantChunk(
            questionEmbedding,
            chunkEmbeddings,
        );

        if (!relevantChunk) {
            return res.status(422).json({
                error: "No relevant PDF context was found",
            });
        }

        const answer = await generateAnswer(promptQuestion, relevantChunk);

        return res.status(200).json({
            answer,
            matchedChunk: relevantChunk,
            chunkCount: chunks.length,
            vectorDatabase: qdrant ? "qdrant" : "local",
        });
    } catch (error) {
        if (error instanceof multer.MulterError) {
            if (error.code === "LIMIT_FILE_SIZE") {
                return res.status(413).json({
                    error: "PDF file must be 10 MB or smaller",
                });
            }

            if (error.code === "LIMIT_UNEXPECTED_FILE") {
                return res.status(400).json({
                    error: "Only PDF files are allowed",
                });
            }
        }

        if (error.message === "NO_READABLE_TEXT") {
            return res.status(422).json({
                error: "No readable text found in the PDF",
            });
        }

        console.error("Failed to process PDF question:", error);
        if (
            error.status === 429
            || error.status === "RESOURCE_EXHAUSTED"
            || error.code === 429
        ) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }

        return res.status(500).json({
            error: "Failed to process the PDF question",
            details: process.env.NODE_ENV === "development" ? error.message : undefined,
        });
    } finally {
        if (req.file) {
            deleteUploadedFile(req.file.path);
        }
    }
});

/**
 * Central Express error handler for unexpected middleware and route failures.
 */
app.use((error, req, res, next) => {
    console.error("Unhandled server error:", error);

    if (error instanceof multer.MulterError) {
        return res.status(400).json({
            error: "Invalid PDF upload",
        });
    }

    return res.status(500).json({
        error: "Internal server error",
    });
});

app.listen(PORT, () => {
    console.log(`Server is running at http://localhost:${PORT}`);
});
