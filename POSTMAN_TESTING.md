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
| Collection configuration | GET `/create-collection` | No body | `503` when Qdrant is not configured |
| Missing PDF | POST `/upload` | Question only | `400` |
| Invalid file type | POST `/upload` | Text file in `pdf` field | `400` |
| Valid PDF | POST `/upload` | PDF file and question | `200`, or `429` when Gemini quota is exhausted |
| Default question | POST `/upload` | PDF file only | `200`, or `429` when Gemini quota is exhausted |
| Unreadable PDF | POST `/upload` | Invalid PDF fixture | `422`, or `500` for parser/runtime failures |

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
