const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");
const { QdrantClient } = require("@qdrant/qdrant-js");
const {
    extractPdfPages,
    findTopChunksLocally,
    splitPagesIntoChunks,
} = require("./pdf-document");

require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const COLLECTION_NAME = "pdf-docs";
const UPLOAD_DIRECTORY = path.join(__dirname, "uploads");
const TOP_K_CHUNKS = 5;
const MAX_STUDY_CONTEXT_CHARS = 100000;
const MAX_COMPARE_DOCUMENTS = 5;
const MAX_IN_MEMORY_DOCUMENTS = 5;
const documents = new Map();
const chatSessions = new Map();
const feedbackEntries = [];
let pendingDocumentUploads = 0;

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

    res.header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }

    next();
});
app.use(express.json({ limit: "1mb" }));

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

function isGeminiQuotaError(error) {
    return error.status === 429
        || error.status === "RESOURCE_EXHAUSTED"
        || error.code === 429;
}

/**
 * Converts text into a Gemini vector embedding.
 * Embeddings for one PDF must all use the same model and return the same size.
 */
async function createEmbeddings(texts) {
    if (texts.length === 0) {
        return [];
    }

    const response = await ai.models.embedContent({
        model: process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001",
        contents: texts,
    });

    const embeddings = response.embeddings?.map((item) => item.values);
    if (
        !Array.isArray(embeddings)
        || embeddings.length !== texts.length
        || embeddings.some((embedding) => !Array.isArray(embedding) || embedding.length === 0)
    ) {
        throw new Error("Gemini did not return embeddings for all input texts");
    }

    return embeddings;
}

async function createEmbedding(text) {
    const [embedding] = await createEmbeddings([text]);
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

async function indexDocumentChunks(documentId, chunks) {
    if (chunks.length === 0) {
        return;
    }

    for (let start = 0; start < chunks.length; start += 100) {
        const batch = chunks.slice(start, start + 100);
        const embeddings = await createEmbeddings(batch.map((chunk) => chunk.text));
        batch.forEach((chunk, index) => {
            chunk.embedding = embeddings[index];
        });
    }

    if (!qdrant) {
        return;
    }

    await ensureCollection(chunks[0].embedding.length);
    const points = chunks.map((chunk) => ({
        id: crypto.randomUUID(),
        vector: chunk.embedding,
        payload: {
            documentId,
            chunkId: chunk.chunkId,
            pageNumber: chunk.pageNumber,
            text: chunk.text,
        },
    }));

    await qdrant.upsert(COLLECTION_NAME, {
        points,
        wait: true,
    });
}

async function findRelevantChunks(documentId, questionEmbedding, chunks, limit = TOP_K_CHUNKS) {
    if (!qdrant) {
        return findTopChunksLocally(questionEmbedding, chunks, limit);
    }

    const searchResults = await qdrant.search(COLLECTION_NAME, {
        vector: questionEmbedding,
        limit,
        filter: {
            must: [{
                key: "documentId",
                match: { value: documentId },
            }],
        },
        with_payload: true,
    });

    const results = searchResults
        .map((item) => {
            const payload = item.payload || {};
            const existingChunk = chunks.find(
                (chunk) => chunk.chunkId === payload.chunkId,
            );

            return existingChunk
                ? { ...existingChunk, score: item.score }
                : null;
        })
        .filter(Boolean);

    return results.length > 0
        ? results
        : findTopChunksLocally(questionEmbedding, chunks, limit);
}

function createCitations(chunks) {
    return chunks.map((chunk, index) => ({
        source: `S${index + 1}`,
        pageNumber: chunk.pageNumber,
        excerpt: chunk.text,
    }));
}

/**
 * Generates an answer grounded in the selected page-aware PDF chunks.
 */
async function generateAnswer(question, relevantChunks, history = []) {
    const context = relevantChunks.map((chunk, index) => (
        `[S${index + 1}, page ${chunk.pageNumber}]\n${chunk.text}`
    )).join("\n\n");
    const conversation = history.map((message) => (
        `${message.role === "assistant" ? "Assistant" : "User"}: ${message.text}`
    )).join("\n");

    const response = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        contents: [
            "Answer using only the supplied PDF context. If the context does not contain the answer, say so.",
            "Cite supporting context inline using its source label, such as [S1].",
            conversation ? `Conversation so far:\n${conversation}` : "",
            `PDF context:\n${context}`,
            `Question:\n${question}`,
        ].filter(Boolean).join("\n\n"),
    });

    return response.text?.trim() || "No answer was generated.";
}

const STUDY_PROMPTS = {
    summary: "Write a concise but comprehensive summary of the document. Organize it by main topic and include the most important conclusions.",
    "key-terms": "Extract the key terms from the document and explain each in a concise, student-friendly way. Return a JSON array of {term, definition}.",
    flashcards: "Create study flashcards from the document. Return a JSON array of {front, back}.",
};

async function generateStudyMaterial(document, type, count) {
    const context = document.chunks.map((chunk) => chunk.text).join("\n\n");
    if (context.length > MAX_STUDY_CONTEXT_CHARS) {
        throw new Error("STUDY_CONTEXT_TOO_LARGE");
    }

    const response = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        config: type === "summary"
            ? undefined
            : { responseMimeType: "application/json" },
        contents: [
            STUDY_PROMPTS[type],
            `Create up to ${count} items where the format supports a count.`,
            "Use only the document context. Do not invent details.",
            `Document context:\n${context}`,
        ].join("\n\n"),
    });

    const text = response.text?.trim();
    if (!text) {
        throw new Error("EMPTY_STUDY_RESPONSE");
    }

    if (type === "summary") {
        return text;
    }

    const material = JSON.parse(text);
    if (!Array.isArray(material)) {
        throw new Error("INVALID_STUDY_RESPONSE");
    }
    return material;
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
 * POST /documents/upload - Indexes one PDF and returns a temporary document ID.
 */
app.post("/documents/upload", upload.single("pdf"), async (req, res) => {
    let reservedSlot = false;

    try {
        if (!req.file) {
            return res.status(400).json({ error: "No PDF file was uploaded" });
        }
        if (documents.size + pendingDocumentUploads >= MAX_IN_MEMORY_DOCUMENTS) {
            return res.status(429).json({
                error: `This demo server stores at most ${MAX_IN_MEMORY_DOCUMENTS} documents at a time`,
            });
        }
        pendingDocumentUploads += 1;
        reservedSlot = true;
        if (!process.env.GEMINI_API_KEY) {
            return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
        }

        const extracted = await extractPdfPages(req.file.path);
        const chunks = splitPagesIntoChunks(extracted.pages);
        const documentId = crypto.randomUUID();

        await indexDocumentChunks(documentId, chunks);

        const document = {
            documentId,
            pdfData: extracted.dataBuffer,
            originalName: path.basename(req.file.originalname),
            pageCount: extracted.pageCount,
            chunks,
            createdAt: new Date().toISOString(),
        };
        documents.set(documentId, document);

        return res.status(201).json({
            documentId,
            filename: document.originalName,
            pageCount: document.pageCount,
            chunkCount: chunks.length,
            visualOnly: chunks.length === 0,
            vectorDatabase: qdrant ? "qdrant" : "local",
        });
    } catch (error) {
        if (isGeminiQuotaError(error)) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }
        if (error.message === "PDF_TOO_LARGE_TO_INDEX") {
            return res.status(413).json({
                error: "PDF has too much text to index at once; split it into smaller PDFs",
            });
        }
        console.error("Failed to index uploaded PDF:", error);
        return res.status(500).json({
            error: "Failed to index the PDF",
            details: process.env.NODE_ENV === "development" ? error.message : undefined,
        });
    } finally {
        if (reservedSlot) {
            pendingDocumentUploads -= 1;
        }
        if (req.file) {
            deleteUploadedFile(req.file.path);
        }
    }
});

function getDocumentSummaries() {
    return [...documents.values()].map((document) => ({
        documentId: document.documentId,
        filename: document.originalName,
        pageCount: document.pageCount,
        chunkCount: document.chunks.length,
        visualOnly: document.chunks.length === 0,
        createdAt: document.createdAt,
    }));
}

app.get("/dashboard", (req, res) => {
    const documentList = getDocumentSummaries();
    return res.status(200).json({
        pdfCount: documentList.length,
        maxPdfs: MAX_IN_MEMORY_DOCUMENTS,
        availableSlots: Math.max(
            0,
            MAX_IN_MEMORY_DOCUMENTS - documentList.length - pendingDocumentUploads,
        ),
        totalPages: documentList.reduce((total, document) => total + document.pageCount, 0),
        documents: documentList,
    });
});

app.get("/documents", (req, res) => {
    const documentList = getDocumentSummaries();
    return res.status(200).json({
        count: documentList.length,
        maxPdfs: MAX_IN_MEMORY_DOCUMENTS,
        documents: documentList,
    });
});

/**
 * POST /documents/:documentId/chat - Chats with a PDF and keeps in-memory history.
 */
app.post("/documents/:documentId/chat", async (req, res) => {
    try {
        const body = req.body || {};
        const document = documents.get(req.params.documentId);
        if (!document) {
            return res.status(404).json({ error: "Document not found; upload it again" });
        }
        if (!process.env.GEMINI_API_KEY) {
            return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
        }

        const question = typeof body.question === "string"
            ? body.question.trim()
            : "";
        if (!question) {
            return res.status(400).json({ error: "A question is required" });
        }
        if (document.chunks.length === 0) {
            return res.status(422).json({
                error: "This PDF has no extractable text; use the visual-question endpoint",
            });
        }

        let session;
        if (body.sessionId) {
            session = chatSessions.get(body.sessionId);
            if (!session || session.documentId !== document.documentId) {
                return res.status(404).json({ error: "Chat session not found for this document" });
            }
        } else {
            session = {
                sessionId: crypto.randomUUID(),
                documentId: document.documentId,
                messages: [],
                createdAt: new Date().toISOString(),
            };
            chatSessions.set(session.sessionId, session);
        }

        const recentHistory = session.messages.slice(-12);
        const priorQuestions = recentHistory
            .filter((message) => message.role === "user")
            .slice(-2)
            .map((message) => message.text);
        const retrievalQuery = [...priorQuestions, question].join("\n");
        const questionEmbedding = await createEmbedding(retrievalQuery);
        const relevantChunks = await findRelevantChunks(
            document.documentId,
            questionEmbedding,
            document.chunks,
        );
        if (relevantChunks.length === 0) {
            return res.status(422).json({ error: "No relevant PDF context was found" });
        }

        const answer = await generateAnswer(question, relevantChunks, recentHistory);
        const citations = createCitations(relevantChunks);
        const messageId = crypto.randomUUID();
        session.messages.push(
            { messageId: crypto.randomUUID(), role: "user", text: question },
            { messageId, role: "assistant", text: answer, citations },
        );
        if (session.messages.length > 40) {
            session.messages.splice(0, session.messages.length - 40);
        }

        return res.status(200).json({
            documentId: document.documentId,
            sessionId: session.sessionId,
            messageId,
            answer,
            citations,
        });
    } catch (error) {
        console.error("Failed to answer PDF chat question:", error);
        if (isGeminiQuotaError(error)) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }
        return res.status(500).json({
            error: "Failed to answer the question",
            details: process.env.NODE_ENV === "development" ? error.message : undefined,
        });
    }
});

/**
 * GET /documents/:documentId/sessions/:sessionId - Returns one chat's history.
 */
app.get("/documents/:documentId/sessions/:sessionId", (req, res) => {
    const session = chatSessions.get(req.params.sessionId);
    if (!session || session.documentId !== req.params.documentId) {
        return res.status(404).json({ error: "Chat session not found for this document" });
    }

    return res.status(200).json({
        sessionId: session.sessionId,
        documentId: session.documentId,
        messages: session.messages,
        createdAt: session.createdAt,
    });
});

app.get("/documents/:documentId/sessions", (req, res) => {
    if (!documents.has(req.params.documentId)) {
        return res.status(404).json({ error: "Document not found" });
    }

    return res.status(200).json({
        sessions: [...chatSessions.values()]
            .filter((session) => session.documentId === req.params.documentId)
            .map((session) => ({
                sessionId: session.sessionId,
                createdAt: session.createdAt,
                messageCount: session.messages.length,
            })),
    });
});

/**
 * POST /documents/:documentId/study - Generates study material from a PDF.
 */
app.post("/documents/:documentId/study", async (req, res) => {
    try {
        const body = req.body || {};
        const document = documents.get(req.params.documentId);
        if (!document) {
            return res.status(404).json({ error: "Document not found; upload it again" });
        }
        if (document.chunks.length === 0) {
            return res.status(422).json({ error: "This PDF has no extractable text" });
        }

        const { type } = body;
        if (!Object.prototype.hasOwnProperty.call(STUDY_PROMPTS, type)) {
            return res.status(400).json({
                error: "type must be summary, key-terms, or flashcards",
            });
        }

        const count = Number.isInteger(body.count)
            ? Math.max(1, Math.min(body.count, 20))
            : 10;
        const material = await generateStudyMaterial(document, type, count);
        const sourcePages = [...new Set(document.chunks.map((chunk) => chunk.pageNumber))];

        return res.status(200).json({
            documentId: document.documentId,
            type,
            material,
            sourcePages,
        });
    } catch (error) {
        if (error.message === "STUDY_CONTEXT_TOO_LARGE") {
            return res.status(413).json({
                error: "PDF is too large for one study-material request; split it into smaller PDFs",
            });
        }
        if (error instanceof SyntaxError || error.message === "INVALID_STUDY_RESPONSE") {
            console.error("Gemini returned invalid study material JSON:", error);
            return res.status(502).json({
                error: "The model returned invalid structured study material; please retry",
            });
        }
        console.error("Failed to generate PDF study material:", error);
        if (isGeminiQuotaError(error)) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }
        return res.status(500).json({ error: "Failed to generate study material" });
    }
});

/**
 * POST /documents/compare - Compares two to five previously indexed PDFs.
 */
app.post("/documents/compare", async (req, res) => {
    try {
        const body = req.body || {};
        const documentIds = Array.isArray(body.documentIds)
            ? [...new Set(body.documentIds)]
            : [];
        if (documentIds.length < 2 || documentIds.length > MAX_COMPARE_DOCUMENTS) {
            return res.status(400).json({
                error: `Provide between 2 and ${MAX_COMPARE_DOCUMENTS} different documentIds`,
            });
        }

        const selectedDocuments = documentIds.map((documentId) => documents.get(documentId));
        if (selectedDocuments.some((document) => !document)) {
            return res.status(404).json({ error: "One or more documents were not found" });
        }
        if (selectedDocuments.some((document) => document.chunks.length === 0)) {
            return res.status(422).json({ error: "All compared PDFs must contain extractable text" });
        }

        const question = typeof body.question === "string" && body.question.trim()
            ? body.question.trim()
            : "Compare the documents and describe their similarities and differences.";
        const queryEmbedding = await createEmbedding(question);
        const retrieved = [];

        for (let index = 0; index < selectedDocuments.length; index += 1) {
            const document = selectedDocuments[index];
            const chunks = await findRelevantChunks(
                document.documentId,
                queryEmbedding,
                document.chunks,
                3,
            );
            for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
                const chunk = chunks[chunkIndex];
                retrieved.push({
                    ...chunk,
                    documentId: document.documentId,
                    filename: document.originalName,
                    source: `D${index + 1}-S${chunkIndex + 1}`,
                });
            }
        }

        const context = retrieved.map((chunk) => (
            `[${chunk.source}, ${chunk.filename}, page ${chunk.pageNumber}]\n${chunk.text}`
        )).join("\n\n");
        const response = await ai.models.generateContent({
            model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
            contents: [
                "Compare the documents using only the supplied context. Cite claims with their source labels.",
                `Question:\n${question}`,
                `Document context:\n${context}`,
            ].join("\n\n"),
        });

        return res.status(200).json({
            comparison: response.text?.trim() || "No comparison was generated.",
            citations: retrieved.map((chunk) => ({
                source: chunk.source,
                documentId: chunk.documentId,
                filename: chunk.filename,
                pageNumber: chunk.pageNumber,
                excerpt: chunk.text,
            })),
        });
    } catch (error) {
        console.error("Failed to compare PDFs:", error);
        if (isGeminiQuotaError(error)) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }
        return res.status(500).json({ error: "Failed to compare the PDFs" });
    }
});

/**
 * POST /documents/:documentId/visual-question - Sends the original PDF to Gemini
 * so it can reason about scanned pages, charts, and diagrams as well as text.
 */
app.post("/documents/:documentId/visual-question", async (req, res) => {
    try {
        const body = req.body || {};
        const document = documents.get(req.params.documentId);
        if (!document) {
            return res.status(404).json({ error: "Document not found; upload it again" });
        }
        const question = typeof body.question === "string"
            ? body.question.trim()
            : "";
        if (!question) {
            return res.status(400).json({ error: "A question is required" });
        }

        const pdfBase64 = document.pdfData.toString("base64");
        const response = await ai.models.generateContent({
            model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
            contents: [{
                role: "user",
                parts: [
                    {
                        inlineData: {
                            mimeType: "application/pdf",
                            data: pdfBase64,
                        },
                    },
                    {
                        text: [
                            "Answer using the attached PDF, including its charts, diagrams, and scanned pages.",
                            "If possible, identify the page that supports your answer.",
                            `Question:\n${question}`,
                        ].join("\n\n"),
                    },
                ],
            }],
        });

        return res.status(200).json({
            documentId: document.documentId,
            answer: response.text?.trim() || "No answer was generated.",
            visualAnalysis: true,
        });
    } catch (error) {
        console.error("Failed to analyze PDF visuals:", error);
        if (isGeminiQuotaError(error)) {
            return res.status(429).json({
                error: "Gemini API quota exceeded. Please wait and try again.",
            });
        }
        return res.status(500).json({ error: "Failed to analyze the PDF" });
    }
});

/**
 * DELETE /documents/:documentId - Removes an in-memory document and its Qdrant vectors.
 */
app.delete("/documents/:documentId", async (req, res) => {
    const document = documents.get(req.params.documentId);
    if (!document) {
        return res.status(404).json({ error: "Document not found" });
    }

    try {
        if (qdrant && document.chunks.length > 0) {
            await qdrant.delete(COLLECTION_NAME, {
                filter: {
                    must: [{
                        key: "documentId",
                        match: { value: document.documentId },
                    }],
                },
                wait: true,
            });
        }

        documents.delete(document.documentId);
        for (const [sessionId, session] of chatSessions) {
            if (session.documentId === document.documentId) {
                chatSessions.delete(sessionId);
            }
        }
        for (let index = feedbackEntries.length - 1; index >= 0; index -= 1) {
            if (feedbackEntries[index].documentId === document.documentId) {
                feedbackEntries.splice(index, 1);
            }
        }
        return res.status(200).json({ message: "Document and chat sessions deleted" });
    } catch (error) {
        console.error("Failed to delete PDF document:", error);
        return res.status(500).json({ error: "Failed to delete the document" });
    }
});

/**
 * POST /feedback - Stores an in-memory rating for an assistant response.
 */
app.post("/feedback", (req, res) => {
    const body = req.body || {};
    const {
        documentId,
        sessionId,
        messageId,
        helpful,
        citationsSupported,
        comment,
    } = body;
    const session = chatSessions.get(sessionId);
    if (
        typeof documentId !== "string"
        || !session
        || session.documentId !== documentId
        || !session.messages.some(
            (message) => message.messageId === messageId && message.role === "assistant",
        )
    ) {
        return res.status(404).json({ error: "Assistant response not found" });
    }
    if (typeof helpful !== "boolean" || typeof citationsSupported !== "boolean") {
        return res.status(400).json({
            error: "helpful and citationsSupported must be boolean values",
        });
    }
    if (comment !== undefined && (typeof comment !== "string" || comment.length > 1000)) {
        return res.status(400).json({ error: "comment must be a string of 1000 characters or fewer" });
    }

    feedbackEntries.push({
        feedbackId: crypto.randomUUID(),
        documentId,
        sessionId,
        messageId,
        helpful,
        citationsSupported,
        comment: comment || "",
        createdAt: new Date().toISOString(),
    });

    return res.status(201).json({ message: "Feedback recorded" });
});

/**
 * GET /feedback/summary - Provides basic aggregate feedback for evaluation.
 */
app.get("/feedback/summary", (req, res) => {
    const count = feedbackEntries.length;
    return res.status(200).json({
        totalResponses: count,
        helpfulResponses: feedbackEntries.filter((entry) => entry.helpful).length,
        supportedCitationResponses: feedbackEntries.filter(
            (entry) => entry.citationsSupported,
        ).length,
    });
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

        const extracted = await extractPdfPages(req.file.path);
        const chunks = splitPagesIntoChunks(extracted.pages);

        if (chunks.length === 0) {
            return res.status(422).json({
                error: "The PDF does not contain enough readable text",
            });
        }

        const chunkEmbeddings = await createEmbeddings(chunks.map((chunk) => chunk.text));
        chunks.forEach((chunk, index) => {
            chunk.embedding = chunkEmbeddings[index];
        });

        const questionEmbedding = await createEmbedding(promptQuestion);
        const relevantChunks = findTopChunksLocally(
            questionEmbedding,
            chunks,
            TOP_K_CHUNKS,
        );
        if (relevantChunks.length === 0) {
            return res.status(422).json({
                error: "No relevant PDF context was found",
            });
        }

        const answer = await generateAnswer(promptQuestion, relevantChunks);

        return res.status(200).json({
            answer,
            matchedChunk: relevantChunks[0].text,
            citations: createCitations(relevantChunks),
            chunkCount: chunks.length,
            vectorDatabase: "local",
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

        if (error.message === "PDF_TOO_LARGE_TO_INDEX") {
            return res.status(413).json({
                error: "PDF has too much text to index at once; split it into smaller PDFs",
            });
        }

        console.error("Failed to process PDF question:", error);
        if (isGeminiQuotaError(error)) {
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
        if (error.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({
                error: "PDF file must be 10 MB or smaller",
            });
        }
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
