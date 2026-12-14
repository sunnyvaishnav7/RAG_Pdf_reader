# PaperMind

PaperMind is a React and Express application for chatting with PDFs, exploring page citations, creating study materials, and comparing documents.

## Run locally

Start the API from the repository root:

```powershell
npm install
npm run dev
```

In another terminal, start the frontend:

```powershell
cd frontend
npm install
npm run dev
```

Open the Vite URL printed in the frontend terminal. The frontend uses `http://localhost:3000` for the API by default; set `VITE_API_URL` in `frontend/.env` to override it.

See [frontend/README.md](frontend/README.md) for UI features and [POSTMAN_TESTING.md](POSTMAN_TESTING.md) for API examples.
