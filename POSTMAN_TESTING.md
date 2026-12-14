# PDF Chat API - Postman Testing Guide

## 1. Start the server

Open a terminal in `D:\ML\server` and run:

```powershell
npm run dev
```

Confirm the server is available at `http://localhost:3000`.

## 2. Import the test files

In Postman:

1. Select **Import**.
2. Import `D:\ML\server\postman\PDF-Chat-API.postman_collection.json`.
3. Import `D:\ML\server\postman\PDF-Chat-API.postman_environment.json`.
4. Select **PDF Chat Local** from the environment dropdown.

## 3. Run the tests

### Individual requests

1. Open **PDF Chat API**.
2. Select a request.
3. Confirm the environment is `PDF Chat Local`.
4. Select **Send**.
5. Open the **Test Results** tab below the response.

### Complete collection

1. Right-click **PDF Chat API**.
2. Select **Run collection**.
3. Select **PDF Chat Local** as the environment.
4. Select **Run PDF Chat API**.

## Test cases

| Test | Method | Request | Expected result |
|---|---|---|---|
| Server health | GET `/` | No body | `200`; status is `ok` |
| Dashboard metrics | GET `/dashboard` | No body | `200`; returns PDF count, available slots, total pages, and documents |
| List in-memory documents | GET `/documents` | No body | `200`; returns currently uploaded document IDs |
| Collection configuration | GET `/create-collection` | No body | `503` when Qdrant is not configured |
| Missing PDF | POST `/upload` | Question only | `400` |
| Invalid file type | POST `/upload` | Text file in `pdf` field | `400` |
| Valid PDF | POST `/upload` | PDF file and question | `200`, or `429` when Gemini quota is exhausted |
| Default question | POST `/upload` | PDF file only | `200`, or `429` when Gemini quota is exhausted |
| Unreadable PDF | POST `/upload` | Invalid PDF fixture | `422`, or `500` for parser/runtime failures |
| Index a PDF | POST `/documents/upload` | PDF file in `pdf` field | `201`; returns `documentId` |
| Chat with citations | POST `/documents/{documentId}/chat` | JSON question | `200`; returns answer, session ID, and page citations |
| Read chat history | GET `/documents/{documentId}/sessions/{sessionId}` | No body | `200`; returns messages |
| Create study material | POST `/documents/{documentId}/study` | JSON type | `200`; returns summary, key terms, or flashcards |
| Compare PDFs | POST `/documents/compare` | JSON with 2–5 document IDs | `200`; returns comparison and page citations |
| Ask about visuals | POST `/documents/{documentId}/visual-question` | JSON question | `200`; Gemini receives the original PDF |
| Rate an answer | POST `/feedback` | JSON answer feedback | `201`; feedback is recorded in memory |
| Feedback metrics | GET `/feedback/summary` | No body | `200`; returns aggregate feedback counts |
| Delete a document | DELETE `/documents/{documentId}` | No body | `200`; removes document and associated in-memory sessions |

## New document APIs

The dashboard endpoint returns a response shaped like:

```json
{
  "pdfCount": 2,
  "maxPdfs": 5,
  "availableSlots": 3,
  "totalPages": 42,
  "documents": []
}
```

Upload documents first using **Body → form-data**, with the file field named `pdf`:

```text
POST {{baseUrl}}/documents/upload
```

The response contains a `documentId`. Use it for chat, study tools, visual questions, and deletion. Call `GET {{baseUrl}}/documents` to list documents held by the current server process.

### Chat

```http
POST {{baseUrl}}/documents/{{documentId}}/chat
Content-Type: application/json
```

```json
{
  "question": "What are the main findings?",
  "sessionId": "optional-session-id-from-a-previous-chat-response"
}
```

Omit `sessionId` to start a chat. The response includes a new/reused `sessionId`, `messageId`, an answer, and citations with page numbers and excerpts. Call `GET {{baseUrl}}/documents/{{documentId}}/sessions` to list chat IDs, or use a specific session ID to read its history.

### Study tools

```http
POST {{baseUrl}}/documents/{{documentId}}/study
Content-Type: application/json
```

```json
{
  "type": "flashcards",
  "count": 8
}
```

`type` can be `summary`, `key-terms`, or `flashcards`. Summary output is text; key terms and flashcards return generated structured items.

### Compare documents

```http
POST {{baseUrl}}/documents/compare
Content-Type: application/json
```

```json
{
  "documentIds": ["first-document-id", "second-document-id"],
  "question": "How do their recommendations differ?"
}
```

### Visual PDF questions

```http
POST {{baseUrl}}/documents/{{documentId}}/visual-question
Content-Type: application/json
```

```json
{
  "question": "Explain the chart on page 3."
}
```

This sends the uploaded PDF to Gemini as a PDF, which can analyze scanned pages, charts, and diagrams. It may incur additional model usage.

### Feedback

```http
POST {{baseUrl}}/feedback
Content-Type: application/json
```

```json
{
  "documentId": "document-id",
  "sessionId": "session-id",
  "messageId": "assistant-message-id",
  "helpful": true,
  "citationsSupported": true,
  "comment": "The answer was clear."
}
```

## Storage and limits

Document data, chat sessions, and feedback are held in memory and disappear when the server restarts. The demo accepts up to five indexed documents at once; delete one before adding more. Uploaded temporary files are removed after indexing. This API has no authentication and is intended for local/demo use, not public deployment.

## Upload setup

For an upload request:

1. Open **Body**.
2. Select **form-data**.
3. Set `pdf` type to **File**.
4. Confirm the fixture file exists.
5. Optionally set `question` to a text value.

Example question:

```text
What are the main topics in this PDF?
```

## Environment values

Update these values if the project is stored elsewhere:

- `baseUrl`: Server address, normally `http://localhost:3000`.
- `validPdfPath`: Path to a readable PDF.
- `invalidPdfPath`: Path to an unreadable or malformed PDF.
- `textFilePath`: Path to a plain text file.

## Important

The valid upload test depends on Gemini credentials and API quota. A `429` response confirms the server's quota-handling behavior but does not mean document processing succeeded. When the quota is available, the same test should return `200` with `answer`, `matchedChunk`, `chunkCount`, and `vectorDatabase`.
