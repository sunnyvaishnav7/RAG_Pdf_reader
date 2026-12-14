# PaperMind frontend

React/Vite interface for the PDF Chat API.

## Run locally

1. Start the API in `D:\ML\server` with `npm run dev`.
2. Start the frontend in `D:\ML\frontend` with `npm run dev`.
3. Open the Vite URL shown in the terminal.

The frontend defaults to `http://localhost:3000` for the API. To use a different
address, set `VITE_API_URL` in the frontend environment.

## Features

- Dashboard with PDF count, total pages, available slots, and per-document open/delete actions.
- Upload and manage up to five PDFs in the current API process.
- Ask follow-up questions and inspect page citations.
- Ask Gemini to analyze charts, diagrams, and scanned pages.
- Generate summaries, key terms, and flashcards.
- Compare two to five uploaded documents.
- Submit answer and citation feedback and view aggregate ratings.

Document IDs, chat sessions, and feedback are held in API memory and are cleared
when the backend restarts.
