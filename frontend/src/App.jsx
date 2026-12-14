import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'

/* -------------------------------------------------------------------------- */
/* Constants & helpers                                                        */
/* -------------------------------------------------------------------------- */

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000'
const MAX_FILE_SIZE = 10 * 1024 * 1024
const DEFAULT_MAX_PDFS = 5
const REQUEST_TIMEOUT_MS = 120000

const STUDY_TYPES = [
  { value: 'summary', label: 'Summary' },
  { value: 'key-terms', label: 'Key terms' },
  { value: 'flashcards', label: 'Flashcards' },
]

const SUGGESTED_QUESTIONS = [
  'Summarize this PDF.',
  'What are the key findings?',
  'List the main topics covered.',
  'What conclusions does the author reach?',
]

const TABS = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'chat', label: 'Chat with PDF' },
  { id: 'study', label: 'Study tools' },
  { id: 'compare', label: 'Compare PDFs' },
]

function formatDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString()
}

async function apiRequest(path, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    const response = await fetch(`${API_URL}${path}`, {
      ...options,
      signal: controller.signal,
    })
    const data = await response.json().catch(() => ({}))

    if (!response.ok) {
      throw new Error(data.error || `The request failed (${response.status}).`)
    }
    return data
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error('The request took too long. Please try again.')
    }
    if (error instanceof TypeError) {
      throw new Error('Cannot reach the server. Check your connection and try again.')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function jsonRequest(method, body) {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function studyResultToText(result) {
  if (!result) return ''
  if (!Array.isArray(result.material)) return String(result.material || '')

  return result.material
    .map((item, index) => {
      const lines = [`${index + 1}. ${item.term || item.front || ''}`]
      if (item.definition) lines.push(item.definition)
      if (item.back) lines.push(item.back)
      return lines.join('\n')
    })
    .join('\n\n')
}

/* -------------------------------------------------------------------------- */
/* Small presentational components                                            */
/* -------------------------------------------------------------------------- */

/** Minimal, safe Markdown renderer (bold, inline code, lists, headings). */
function renderInline(text) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={index}>{part.slice(1, -1)}</code>
    }
    return part
  })
}

function parseBlocks(text) {
  const lines = String(text || '').split('\n')
  const blocks = []
  let paragraph = []
  let list = null

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ type: 'p', text: paragraph.join(' ') })
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push(list)
      list = null
    }
  }

  for (const line of lines) {
    const listMatch = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)$/)
    const headingMatch = line.match(/^#{1,4}\s+(.*)$/)

    if (listMatch) {
      flushParagraph()
      const ordered = /\d/.test(listMatch[1])
      if (!list || list.ordered !== ordered) {
        flushList()
        list = { type: 'list', ordered, items: [] }
      }
      list.items.push(listMatch[2])
    } else if (headingMatch) {
      flushParagraph()
      flushList()
      blocks.push({ type: 'heading', text: headingMatch[1] })
    } else if (!line.trim()) {
      flushParagraph()
      flushList()
    } else {
      flushList()
      paragraph.push(line.trim())
    }
  }
  flushParagraph()
  flushList()
  return blocks
}

function Markdown({ text }) {
  const blocks = useMemo(() => parseBlocks(text), [text])

  return (
    <div className="markdown">
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          return <p className="markdown-heading" key={index}>{renderInline(block.text)}</p>
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul'
          return (
            <Tag key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item)}</li>
              ))}
            </Tag>
          )
        }
        return <p key={index}>{renderInline(block.text)}</p>
      })}
    </div>
  )
}

function Toast({ status, onDismiss }) {
  if (!status) return null
  const isError = status.type === 'error'

  return (
    <div
      className={`toast ${isError ? 'is-error' : 'is-notice'}`}
      role={isError ? 'alert' : 'status'}
    >
      <span>{status.text}</span>
      <button type="button" className="toast-close" onClick={onDismiss} aria-label="Dismiss message">
        ×
      </button>
    </div>
  )
}

function ConfirmDialog({ title, message, confirmLabel, busy, onConfirm, onCancel }) {
  const confirmRef = useRef(null)

  useEffect(() => {
    confirmRef.current?.focus()
    function handleKey(event) {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [onCancel])

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id="confirm-title">{title}</h2>
        <p id="confirm-message">{message}</p>
        <div className="modal-actions">
          <button className="secondary-button" type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="danger-button" type="button" onClick={onConfirm} ref={confirmRef} disabled={busy}>
            {busy ? 'Deleting…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function CitationList({ citations, showFilename = false }) {
  if (!citations?.length) return null

  return (
    <div className="citation-list">
      <h3>Sources in your PDF</h3>
      {citations.map((citation, index) => (
        <details className="citation" key={`${citation.source}-${citation.pageNumber}-${index}`}>
          <summary>
            <span className="citation-tag">{citation.source}</span>
            {showFilename && citation.filename ? `${citation.filename} · ` : ''}
            Page {citation.pageNumber}
          </summary>
          <p>{citation.excerpt}</p>
        </details>
      ))}
    </div>
  )
}

function FeedbackBox({ message, choices = {}, busy, onChange, onSubmit }) {
  if (choices.submitted) {
    return <div className="feedback-box"><span className="feedback-thanks">Thanks for the feedback.</span></div>
  }

  return (
    <div className="feedback-box">
      <label>
        Helpful?
        <select value={choices.helpful || ''} onChange={(event) => onChange(message.messageId, 'helpful', event.target.value)}>
          <option value="">Choose</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      </label>
      <label>
        Sources support it?
        <select
          value={choices.citationsSupported || ''}
          onChange={(event) => onChange(message.messageId, 'citationsSupported', event.target.value)}
        >
          <option value="">Choose</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      </label>
      <button className="small-button" type="button" onClick={() => onSubmit(message)} disabled={busy}>
        {busy ? 'Saving…' : 'Send feedback'}
      </button>
    </div>
  )
}

function StudyItem({ type, item, index }) {
  const [flipped, setFlipped] = useState(false)

  const title = item.term || item.front || `Item ${index + 1}`
  const isFlashcard = type === 'flashcards' && item.front

  if (isFlashcard) {
    return (
      <button
        type="button"
        className={`flashcard ${flipped ? 'is-flipped' : ''}`}
        onClick={() => setFlipped((current) => !current)}
        aria-pressed={flipped}
      >
        <span className="flashcard-side">{flipped ? 'Back' : 'Front'}</span>
        <span className="flashcard-text">{flipped ? item.back : item.front}</span>
        <span className="flashcard-hint">Click to flip</span>
      </button>
    )
  }

  return (
    <article className="study-item">
      <h4>
        <span className="study-item-number">{index + 1}.</span> {title}
      </h4>
      {item.definition && <p>{item.definition}</p>}
      {item.back && <p>{item.back}</p>}
    </article>
  )
}

/* -------------------------------------------------------------------------- */
/* App                                                                        */
/* -------------------------------------------------------------------------- */

function App() {
  const fileInputRef = useRef(null)
  const conversationEndRef = useRef(null)
  const selectedIdRef = useRef('')

  const [dashboard, setDashboard] = useState(null)
  const [selectedDocumentId, setSelectedDocumentId] = useState('')
  const [selectedFiles, setSelectedFiles] = useState([])
  const [question, setQuestion] = useState('')
  const [messages, setMessages] = useState([])
  const [sessionId, setSessionId] = useState('')
  const [activeTab, setActiveTab] = useState('dashboard')
  const [studyType, setStudyType] = useState('summary')
  const [studyCount, setStudyCount] = useState(8)
  const [studyResult, setStudyResult] = useState(null)
  const [compareIds, setCompareIds] = useState([])
  const [compareQuestion, setCompareQuestion] = useState('')
  const [compareResult, setCompareResult] = useState(null)
  const [feedbackChoices, setFeedbackChoices] = useState({})
  const [feedbackStats, setFeedbackStats] = useState(null)
  const [showFeedbackStats, setShowFeedbackStats] = useState(false)
  const [visualMode, setVisualMode] = useState(false)
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const [pendingDelete, setPendingDelete] = useState(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)

  // Single source of truth: documents are derived from the dashboard payload.
  const documents = useMemo(() => dashboard?.documents ?? [], [dashboard])
  const maxPdfs = dashboard?.maxPdfs ?? DEFAULT_MAX_PDFS
  const availableSlots = dashboard?.availableSlots ?? Math.max(0, maxPdfs - documents.length)
  const totalPages = dashboard?.totalPages ?? documents.reduce((sum, doc) => sum + (doc.pageCount || 0), 0)
  const selectedDocument = documents.find((doc) => doc.documentId === selectedDocumentId)

  const showError = useCallback((text) => setStatus({ type: 'error', text }), [])
  const showNotice = useCallback((text) => setStatus({ type: 'notice', text }), [])
  const clearStatus = useCallback(() => setStatus(null), [])

  const refreshDashboard = useCallback(async () => {
    const data = await apiRequest('/dashboard')
    setDashboard(data)
    return data
  }, [])

  useEffect(() => {
    selectedIdRef.current = selectedDocumentId
  }, [selectedDocumentId])

  // Notices fade away on their own; errors stay until dismissed.
  useEffect(() => {
    if (status?.type !== 'notice') return undefined
    const timer = setTimeout(() => setStatus(null), 6000)
    return () => clearTimeout(timer)
  }, [status])

  // Initial load.
  useEffect(() => {
    let ignore = false

    async function loadDocuments() {
      try {
        const data = await apiRequest('/dashboard')
        if (ignore) return
        setDashboard(data)
        const first = data.documents?.[0]
        if (first) {
          setSelectedDocumentId(first.documentId)
          setVisualMode(Boolean(first.visualOnly))
          setCompareIds(data.documents.slice(0, DEFAULT_MAX_PDFS).map((doc) => doc.documentId))
        }
      } catch (requestError) {
        if (!ignore) showError(requestError.message)
      }
    }

    loadDocuments()
    return () => {
      ignore = true
    }
  }, [showError])

  // Restore the latest chat session whenever the selected document changes.
  useEffect(() => {
    if (!selectedDocumentId) return undefined
    let ignore = false

    async function restoreLatestSession() {
      try {
        const data = await apiRequest(`/documents/${encodeURIComponent(selectedDocumentId)}/sessions`)
        const latestSession = data.sessions?.at(-1)
        if (!latestSession || ignore) return

        const history = await apiRequest(
          `/documents/${encodeURIComponent(selectedDocumentId)}/sessions/${encodeURIComponent(latestSession.sessionId)}`,
        )
        if (!ignore) {
          setSessionId(history.sessionId)
          setMessages(history.messages || [])
        }
      } catch (requestError) {
        if (!ignore) showError(requestError.message)
      }
    }

    restoreLatestSession()
    return () => {
      ignore = true
    }
  }, [selectedDocumentId, showError])

  // Keep the newest message in view.
  useEffect(() => {
    conversationEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, busy])

  /* ------------------------------ Documents ------------------------------- */

  function activateDocument(documentId, list = documents) {
    const doc = list.find((item) => item.documentId === documentId)
    setSelectedDocumentId(documentId)
    setMessages([])
    setSessionId('')
    setStudyResult(null)
    setCompareResult(null)
    setVisualMode(Boolean(doc?.visualOnly))
    setSidebarOpen(false)
    clearStatus()
  }

  function chooseFiles(fileList) {
    clearStatus()
    const files = Array.from(fileList || [])
    if (!files.length) return

    const invalidFile = files.find(
      (file) => file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'),
    )
    if (invalidFile) {
      setSelectedFiles([])
      showError(`${invalidFile.name} is not a PDF.`)
      return
    }

    const oversizedFile = files.find((file) => file.size > MAX_FILE_SIZE)
    if (oversizedFile) {
      setSelectedFiles([])
      showError(`${oversizedFile.name} is larger than 10 MB.`)
      return
    }

    setSelectedFiles(files)
  }

  async function handleUpload() {
    if (!selectedFiles.length) {
      showError('Choose one or more PDF files first.')
      return
    }
    if (documents.length + selectedFiles.length > maxPdfs) {
      showError(`The demo server holds up to ${maxPdfs} PDFs at a time. Delete a document before adding more.`)
      return
    }

    setBusy('upload')
    clearStatus()

    const uploaded = []
    const failed = []

    for (const file of selectedFiles) {
      try {
        const formData = new FormData()
        formData.append('pdf', file)
        const data = await apiRequest('/documents/upload', { method: 'POST', body: formData })
        uploaded.push(data.documentId)
      } catch (requestError) {
        failed.push(`${file.name}: ${requestError.message}`)
      }
    }

    try {
      const data = await refreshDashboard()
      if (uploaded.length) {
        activateDocument(uploaded.at(-1), data.documents || [])
        setCompareIds((current) => [...new Set([...current, ...uploaded])].slice(0, 5))
      }
    } catch (requestError) {
      failed.push(requestError.message)
    }

    setSelectedFiles([])
    if (fileInputRef.current) fileInputRef.current.value = ''

    if (failed.length) {
      const prefix = uploaded.length ? `${uploaded.length} indexed, ${failed.length} failed. ` : ''
      showError(`${prefix}${failed.join(' ')}`)
    } else {
      showNotice(`${uploaded.length} PDF${uploaded.length === 1 ? '' : 's'} indexed and ready to use.`)
    }
    setBusy('')
  }

  async function deleteDocument(documentId) {
    const doc = documents.find((item) => item.documentId === documentId)
    if (!doc) return

    setBusy(`delete-${documentId}`)
    clearStatus()
    try {
      await apiRequest(`/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' })
      const data = await refreshDashboard()
      setCompareIds((current) => current.filter((id) => id !== documentId))
      if (documentId === selectedDocumentId) {
        activateDocument(data.documents?.[0]?.documentId || '', data.documents || [])
      }
      showNotice(`"${doc.filename}" was deleted.`)
    } catch (requestError) {
      showError(requestError.message)
    } finally {
      setBusy('')
      setPendingDelete(null)
    }
  }

  /* ---------------------------------- Chat -------------------------------- */

  async function sendQuestion(text) {
    const prompt = text.trim()
    if (!prompt || !selectedDocument || busy) return

    const documentIdAtSend = selectedDocumentId
    const userMessage = { messageId: `local-${Date.now()}`, role: 'user', text: prompt }

    // Optimistic: show the question right away.
    setMessages((current) => [...current, userMessage])
    setQuestion('')
    setBusy('chat')
    clearStatus()

    try {
      const base = `/documents/${encodeURIComponent(documentIdAtSend)}`
      const data = visualMode
        ? await apiRequest(`${base}/visual-question`, jsonRequest('POST', { question: prompt }))
        : await apiRequest(
          `${base}/chat`,
          jsonRequest('POST', { question: prompt, ...(sessionId ? { sessionId } : {}) }),
        )

      // The user switched documents while we waited; drop the stale answer.
      if (selectedIdRef.current !== documentIdAtSend) return

      if (!visualMode && data.sessionId) setSessionId(data.sessionId)
      setMessages((current) => [
        ...current,
        {
          messageId: data.messageId || '',
          role: 'assistant',
          text: data.answer || '',
          citations: data.citations || [],
          visualAnalysis: Boolean(data.visualAnalysis),
        },
      ])
    } catch (requestError) {
      if (selectedIdRef.current !== documentIdAtSend) return
      setMessages((current) => current.filter((message) => message.messageId !== userMessage.messageId))
      setQuestion(prompt)
      showError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  function handleQuestionSubmit(event) {
    event.preventDefault()
    sendQuestion(question)
  }

  function handleQuestionKeyDown(event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      sendQuestion(question)
    }
  }

  function startNewChat() {
    setSessionId('')
    setMessages([])
    showNotice('New chat started. Your previous session remains available.')
  }

  /* ------------------------------- Feedback ------------------------------- */

  function setFeedbackChoice(messageId, field, value) {
    setFeedbackChoices((current) => ({
      ...current,
      [messageId]: { ...current[messageId], [field]: value },
    }))
  }

  async function submitFeedback(message) {
    const choices = feedbackChoices[message.messageId]
    if (!choices?.helpful || !choices?.citationsSupported) {
      showError('Choose both feedback answers before submitting.')
      return
    }

    setBusy(`feedback-${message.messageId}`)
    clearStatus()
    try {
      await apiRequest(
        '/feedback',
        jsonRequest('POST', {
          documentId: selectedDocumentId,
          sessionId,
          messageId: message.messageId,
          helpful: choices.helpful === 'yes',
          citationsSupported: choices.citationsSupported === 'yes',
        }),
      )
      setFeedbackChoice(message.messageId, 'submitted', true)
    } catch (requestError) {
      showError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function toggleFeedbackStats() {
    const opening = !showFeedbackStats
    setShowFeedbackStats(opening)
    if (!opening) return

    clearStatus()
    try {
      setFeedbackStats(await apiRequest('/feedback/summary'))
    } catch (requestError) {
      showError(requestError.message)
    }
  }

  /* ------------------------------ Study tools ----------------------------- */

  async function handleStudy() {
    if (!selectedDocument) {
      showError('Upload or select a PDF first.')
      return
    }

    const count = Math.min(20, Math.max(1, Number(studyCount) || 8))
    setStudyCount(count)
    setBusy('study')
    clearStatus()
    setStudyResult(null)
    try {
      const data = await apiRequest(
        `/documents/${encodeURIComponent(selectedDocumentId)}/study`,
        jsonRequest('POST', { type: studyType, count }),
      )
      setStudyResult(data)
    } catch (requestError) {
      showError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  async function handleCopyStudy() {
    const ok = await copyText(studyResultToText(studyResult))
    if (ok) showNotice('Copied to clipboard.')
    else showError('Could not copy. Select the text and copy it manually.')
  }

  /* -------------------------------- Compare ------------------------------- */

  function toggleCompareDocument(documentId) {
    setCompareIds((current) => {
      if (current.includes(documentId)) return current.filter((id) => id !== documentId)
      return current.length < 5 ? [...current, documentId] : current
    })
  }

  async function handleCompare(event) {
    event.preventDefault()
    if (compareIds.length < 2 || compareIds.length > 5) {
      showError('Select between two and five PDFs to compare.')
      return
    }

    setBusy('compare')
    clearStatus()
    setCompareResult(null)
    try {
      const data = await apiRequest(
        '/documents/compare',
        jsonRequest('POST', {
          documentIds: compareIds,
          question: compareQuestion.trim() || undefined,
        }),
      )
      setCompareResult(data)
    } catch (requestError) {
      showError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  /* --------------------------------- Render -------------------------------- */

  const isDashboard = activeTab === 'dashboard'
  const needsDocument = (activeTab === 'chat' || activeTab === 'study') && !selectedDocument

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="header-left">
          <button
            className="menu-button quiet-button"
            type="button"
            onClick={() => setSidebarOpen((open) => !open)}
            aria-expanded={sidebarOpen}
            aria-controls="library-sidebar"
          >
            Library
          </button>
          <button className="brand" type="button" onClick={() => { setActiveTab('dashboard'); clearStatus() }} aria-label="Papermind home">
            <span className="brand-mark">P</span>
            <span>papermind</span>
          </button>
        </div>
        <div className="header-actions">
          <button
            className="quiet-button"
            type="button"
            onClick={toggleFeedbackStats}
            aria-expanded={showFeedbackStats}
          >
            Feedback stats
          </button>
        </div>
      </header>

      <div className="workspace">
        {sidebarOpen && <div className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-hidden="true" />}

        <aside className={`sidebar ${sidebarOpen ? 'is-open' : ''}`} id="library-sidebar" aria-label="Document library">
          <div className="sidebar-heading">
            <h2>Documents</h2>
            <span className="document-count" aria-label={`${documents.length} of ${maxPdfs} slots used`}>
              {dashboard?.pdfCount ?? documents.length}/{maxPdfs}
            </span>
          </div>

          <label
            className={`upload-area ${isDragging ? 'is-dragging' : ''}`}
            onDragEnter={(event) => { event.preventDefault(); setIsDragging(true) }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(event) => {
              event.preventDefault()
              setIsDragging(false)
              chooseFiles(event.dataTransfer.files)
            }}
          >
            <input
              ref={fileInputRef}
              className="file-input"
              id="pdf-files"
              type="file"
              accept="application/pdf,.pdf"
              multiple
              onChange={(event) => chooseFiles(event.target.files)}
              aria-label="Choose PDF files"
            />
            <span className="upload-plus" aria-hidden="true">+</span>
            <strong>Add PDFs</strong>
            <span className="muted-copy">Drop files or browse. 10 MB max each.</span>
          </label>

          {selectedFiles.length > 0 && (
            <div className="pending-files">
              <p>{selectedFiles.length} PDF{selectedFiles.length === 1 ? '' : 's'} selected</p>
              {selectedFiles.map((file) => (
                <span key={`${file.name}-${file.lastModified}`}>{file.name}</span>
              ))}
              <button className="primary-button full-width" type="button" onClick={handleUpload} disabled={Boolean(busy)}>
                {busy === 'upload' ? 'Indexing PDFs…' : 'Upload and index'}
              </button>
              {busy === 'upload' && <div className="progress-bar" aria-hidden="true"><i /></div>}
            </div>
          )}

          <div className="document-list">
            {documents.length === 0 ? (
              <p className="empty-library">Your uploaded PDFs will appear here.</p>
            ) : documents.map((doc) => (
              <button
                className={`document-item ${doc.documentId === selectedDocumentId ? 'is-selected' : ''}`}
                key={doc.documentId}
                type="button"
                onClick={() => activateDocument(doc.documentId)}
                aria-current={doc.documentId === selectedDocumentId}
              >
                <span className="document-icon" aria-hidden="true">PDF</span>
                <span className="document-copy">
                  <strong title={doc.filename}>{doc.filename}</strong>
                  <small>
                    {doc.pageCount} pages
                    {doc.visualOnly ? ', visual only' : `, ${doc.chunkCount} sections`}
                  </small>
                </span>
              </button>
            ))}
          </div>

          {selectedDocument && (
            <button
              className="delete-document"
              type="button"
              onClick={() => setPendingDelete(selectedDocument)}
              disabled={Boolean(busy)}
            >
              Remove selected PDF
            </button>
          )}

          <div className="privacy-note">
            <span aria-hidden="true">i</span>
            <p>Demo storage is temporary. Documents and chats clear when the server restarts.</p>
          </div>
        </aside>

        <section className="main-panel">
          {isDashboard ? (
            <div className="welcome-row">
              <div>
                <h1>Your documents, at a glance.</h1>
                <p className="subtitle">Manage your PDF library, then chat with it, study from it, or compare documents.</p>
              </div>
            </div>
          ) : (
            selectedDocument && (
              <div className="active-document">
                <span className="active-dot" aria-hidden="true" />
                <span title={selectedDocument.filename}>Working with {selectedDocument.filename}</span>
              </div>
            )
          )}

          {showFeedbackStats && (
            <section className="stats-card" aria-live="polite" aria-label="Feedback statistics">
              <div><span className="stats-number">{feedbackStats?.totalResponses ?? '—'}</span><span>Total ratings</span></div>
              <div><span className="stats-number">{feedbackStats?.helpfulResponses ?? '—'}</span><span>Helpful</span></div>
              <div><span className="stats-number">{feedbackStats?.supportedCitationResponses ?? '—'}</span><span>Citations supported</span></div>
            </section>
          )}

          <div className="feature-tabs" role="tablist" aria-label="Document tools">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                id={`tab-${tab.id}`}
                role="tab"
                type="button"
                aria-selected={activeTab === tab.id}
                aria-controls={`panel-${tab.id}`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={activeTab === tab.id ? 'tab-button is-active' : 'tab-button'}
                onClick={() => { setActiveTab(tab.id); clearStatus() }}
                onKeyDown={(event) => {
                  const index = TABS.findIndex((item) => item.id === tab.id)
                  const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
                  if (!offset) return
                  event.preventDefault()
                  const next = TABS[(index + offset + TABS.length) % TABS.length]
                  setActiveTab(next.id)
                  document.getElementById(`tab-${next.id}`)?.focus()
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <Toast status={status} onDismiss={clearStatus} />

          {/* ------------------------------ Dashboard ----------------------------- */}
          {isDashboard && (
            <section className="dashboard-page" id="panel-dashboard" role="tabpanel" aria-labelledby="tab-dashboard">
              <div className="dashboard-title-row">
                <div>
                  <h2>PDF dashboard</h2>
                  <p className="dashboard-description">Your uploaded files, their page counts, and library capacity.</p>
                </div>
                <button
                  className="primary-button"
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={availableSlots <= 0}
                >
                  Add PDFs
                </button>
              </div>

              <div className="dashboard-metrics">
                <article className="metric-card">
                  <span className="metric-label">PDFs available</span>
                  <strong>{dashboard?.pdfCount ?? documents.length}</strong>
                  <span className="metric-footnote">of {maxPdfs} library slots</span>
                </article>
                <article className="metric-card">
                  <span className="metric-label">Pages indexed</span>
                  <strong>{totalPages}</strong>
                  <span className="metric-footnote">across your documents</span>
                </article>
                <article className="metric-card">
                  <span className="metric-label">Available slots</span>
                  <strong>{availableSlots}</strong>
                  <span className="metric-footnote">ready for another PDF</span>
                </article>
              </div>

              <div className="dashboard-table-card">
                <div className="table-card-heading">
                  <h3>Uploaded documents</h3>
                  <span>{dashboard?.pdfCount ?? documents.length} total</span>
                </div>

                {documents.length > 0 ? (
                  <div className="document-table-wrap">
                    <table className="document-table">
                      <thead>
                        <tr>
                          <th scope="col">Document</th>
                          <th scope="col">Pages</th>
                          <th scope="col">Sections</th>
                          <th scope="col">Added</th>
                          <th scope="col"><span className="visually-hidden">Actions</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        {documents.map((doc) => (
                          <tr key={doc.documentId}>
                            <td>
                              <div className="table-document-name">
                                <span className="document-icon" aria-hidden="true">PDF</span>
                                <span>
                                  <strong title={doc.filename}>{doc.filename}</strong>
                                  <small>{doc.visualOnly ? 'Visual PDF' : 'Ready to chat'}</small>
                                </span>
                              </div>
                            </td>
                            <td>{doc.pageCount}</td>
                            <td>{doc.chunkCount}</td>
                            <td>{formatDate(doc.createdAt)}</td>
                            <td>
                              <div className="table-actions">
                                <button
                                  className="table-action"
                                  type="button"
                                  onClick={() => { activateDocument(doc.documentId); setActiveTab('chat') }}
                                >
                                  Open
                                </button>
                                <button
                                  className="table-action"
                                  type="button"
                                  onClick={() => setPendingDelete(doc)}
                                  disabled={Boolean(busy)}
                                >
                                  Delete
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="dashboard-empty">
                    <span className="empty-file-mark" aria-hidden="true">PDF</span>
                    <h3>No PDFs yet</h3>
                    <p>Upload your first document to start chatting, studying, and comparing.</p>
                    <button className="secondary-button" type="button" onClick={() => fileInputRef.current?.click()}>
                      Upload a PDF
                    </button>
                  </div>
                )}
              </div>
            </section>
          )}

          {needsDocument && (
            <div className="empty-state">
              <div className="empty-illustration" aria-hidden="true">PDF</div>
              <h2>Start with a document</h2>
              <p>Add a PDF to chat, generate study materials, or compare it with another document.</p>
              <button className="primary-button" type="button" onClick={() => fileInputRef.current?.click()}>
                Choose a PDF
              </button>
            </div>
          )}

          {/* --------------------------------- Chat -------------------------------- */}
          {selectedDocument && activeTab === 'chat' && (
            <section className="tool-card chat-card" id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
              <div className="tool-heading">
                <h2>Ask your document</h2>
                <button className="quiet-button" type="button" onClick={startNewChat} disabled={Boolean(busy)}>
                  New chat
                </button>
              </div>

              <div className="conversation" aria-live="polite">
                {messages.length === 0 && busy !== 'chat' && (
                  <div className="chat-empty">
                    <p>
                      {selectedDocument.visualOnly
                        ? 'This PDF has no selectable text. Ask a visual question about its pages, charts, or scans.'
                        : 'Ask a question to get an answer grounded in the PDF, with page citations.'}
                    </p>
                    <div className="suggestion-chips">
                      {SUGGESTED_QUESTIONS.map((suggestion) => (
                        <button
                          className="chip"
                          type="button"
                          key={suggestion}
                          onClick={() => sendQuestion(suggestion)}
                          disabled={Boolean(busy)}
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {messages.map((message, index) => (
                  <article
                    className={`chat-message ${message.role}`}
                    key={message.messageId || `${message.role}-${index}`}
                  >
                    <span className="message-role">
                      {message.role === 'assistant'
                        ? (message.visualAnalysis ? 'Visual analysis' : 'Papermind')
                        : 'You'}
                    </span>
                    {message.role === 'assistant'
                      ? <Markdown text={message.text} />
                      : <p className="answer-text">{message.text}</p>}

                    {message.role === 'assistant' && <CitationList citations={message.citations} />}

                    {message.role === 'assistant' && message.messageId && !message.visualAnalysis && sessionId && (
                      <FeedbackBox
                        message={message}
                        choices={feedbackChoices[message.messageId]}
                        busy={busy === `feedback-${message.messageId}`}
                        onChange={setFeedbackChoice}
                        onSubmit={submitFeedback}
                      />
                    )}
                  </article>
                ))}

                {busy === 'chat' && (
                  <article className="chat-message assistant is-thinking" aria-label="Papermind is thinking">
                    <span className="message-role">Papermind</span>
                    <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span className="visually-hidden">Thinking…</span>
                  </article>
                )}
                <div ref={conversationEndRef} />
              </div>

              <form className="question-form" onSubmit={handleQuestionSubmit}>
                <label className="visually-hidden" htmlFor="question">Your question</label>
                <textarea
                  id="question"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={handleQuestionKeyDown}
                  placeholder="What are the main findings? (Enter to send, Shift+Enter for a new line)"
                  rows={2}
                  disabled={busy === 'chat'}
                />
                <div className="question-controls">
                  <label className="toggle-control">
                    <input
                      type="checkbox"
                      checked={visualMode}
                      onChange={(event) => setVisualMode(event.target.checked)}
                    />
                    <span>Include charts and scanned pages</span>
                  </label>
                  <button className="primary-button" type="submit" disabled={Boolean(busy) || !question.trim()}>
                    {busy === 'chat' ? 'Thinking…' : visualMode ? 'Ask visually' : 'Ask PDF'}
                  </button>
                </div>
              </form>
            </section>
          )}

          {/* -------------------------------- Study -------------------------------- */}
          {selectedDocument && activeTab === 'study' && (
            <section className="tool-card" id="panel-study" role="tabpanel" aria-labelledby="tab-study">
              <div className="tool-heading">
                <h2>Build a study set</h2>
              </div>
              <p className="tool-description">Create learning materials grounded in the selected document.</p>

              <div className="study-controls">
                <label>
                  Material
                  <select value={studyType} onChange={(event) => { setStudyType(event.target.value); setStudyResult(null) }}>
                    {STUDY_TYPES.map((type) => (
                      <option key={type.value} value={type.value}>{type.label}</option>
                    ))}
                  </select>
                </label>
                {studyType !== 'summary' && (
                  <label>
                    Number of items
                    <input
                      type="number"
                      min="1"
                      max="20"
                      value={studyCount}
                      onChange={(event) => setStudyCount(event.target.value)}
                    />
                  </label>
                )}
                <button className="primary-button" type="button" onClick={handleStudy} disabled={Boolean(busy)}>
                  {busy === 'study' ? 'Creating…' : 'Generate'}
                </button>
              </div>

              {busy === 'study' && (
                <div className="skeleton-stack" aria-hidden="true">
                  <div className="skeleton" /><div className="skeleton" /><div className="skeleton short" />
                </div>
              )}

              {studyResult && (
                <div className="study-result">
                  <div className="result-heading">
                    <h3>{STUDY_TYPES.find((type) => type.value === studyResult.type)?.label}</h3>
                    <div className="result-meta">
                      {studyResult.sourcePages?.length > 0 && (
                        <span>Sources: pages {studyResult.sourcePages.join(', ')}</span>
                      )}
                      <button className="small-button" type="button" onClick={handleCopyStudy}>Copy</button>
                    </div>
                  </div>

                  {Array.isArray(studyResult.material) ? (
                    <div className={`study-items ${studyResult.type === 'flashcards' ? 'is-grid' : ''}`}>
                      {studyResult.material.map((item, index) => (
                        <StudyItem
                          key={`${studyResult.type}-${index}`}
                          type={studyResult.type}
                          item={item}
                          index={index}
                        />
                      ))}
                    </div>
                  ) : (
                    <Markdown text={studyResult.material} />
                  )}
                </div>
              )}
            </section>
          )}

          {/* ------------------------------- Compare ------------------------------- */}
          {activeTab === 'compare' && (
            <section className="tool-card" id="panel-compare" role="tabpanel" aria-labelledby="tab-compare">
              <div className="tool-heading">
                <h2>Compare PDFs</h2>
                <span className="selection-count">{compareIds.length} selected</span>
              </div>
              <p className="tool-description">Choose two to five indexed PDFs to find shared ideas and differences.</p>

              <div className="compare-list">
                {documents.map((doc) => (
                  <label className="compare-option" key={doc.documentId}>
                    <input
                      type="checkbox"
                      checked={compareIds.includes(doc.documentId)}
                      disabled={!compareIds.includes(doc.documentId) && compareIds.length >= 5}
                      onChange={() => toggleCompareDocument(doc.documentId)}
                    />
                    <span>
                      <strong title={doc.filename}>{doc.filename}</strong>
                      <small>{doc.pageCount} pages</small>
                    </span>
                  </label>
                ))}
                {documents.length === 0 && <p className="empty-library">Upload at least two PDFs to compare them.</p>}
              </div>

              <form className="compare-form" onSubmit={handleCompare}>
                <label htmlFor="compare-question">What would you like to compare?</label>
                <textarea
                  id="compare-question"
                  value={compareQuestion}
                  onChange={(event) => setCompareQuestion(event.target.value)}
                  placeholder="How do their recommendations differ?"
                  rows={3}
                  disabled={busy === 'compare'}
                />
                <button className="primary-button" type="submit" disabled={Boolean(busy) || compareIds.length < 2}>
                  {busy === 'compare' ? 'Comparing…' : 'Compare selected PDFs'}
                </button>
              </form>

              {busy === 'compare' && (
                <div className="skeleton-stack" aria-hidden="true">
                  <div className="skeleton" /><div className="skeleton" /><div className="skeleton short" />
                </div>
              )}

              {compareResult && (
                <article className="comparison-result">
                  <h3>Comparison</h3>
                  <Markdown text={compareResult.comparison} />
                  <CitationList citations={compareResult.citations} showFilename />
                </article>
              )}
            </section>
          )}
        </section>
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title="Delete this PDF?"
          message={`"${pendingDelete.filename}" and its chat history will be permanently removed.`}
          confirmLabel="Delete PDF"
          busy={busy === `delete-${pendingDelete.documentId}`}
          onConfirm={() => deleteDocument(pendingDelete.documentId)}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </main>
  )
}

export default App