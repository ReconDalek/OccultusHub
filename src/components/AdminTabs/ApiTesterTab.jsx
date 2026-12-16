import { useState } from 'react'
import { API_BASE_URL } from '../../config/api'

// Lets an admin see a raw Torn API response without needing api.torn.com to
// be reachable from their own machine — this Worker calls Torn constantly
// already, so it just proxies one GET through, server-side, using the
// caller's own stored key (never pasted in, never shown here).
export default function ApiTesterTab() {
  const [path, setPath] = useState('faction/attacks?limit=5&sort=DESC')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)

  const token = localStorage.getItem('occultusSession')

  async function send(pathToSend) {
    setLoading(true); setError(null)
    try {
      const res = await fetch(`${API_BASE_URL}/api/admin/api-tester`, {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: pathToSend }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
      setResult(json)
    } catch (err) {
      setError(err.message)
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    send(path)
  }

  function followLink(url) {
    if (!url) return
    setPath(url)
    send(url)
  }

  const links = result?.body?._metadata?.links || {}

  const inputStyle = {
    background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.12)',
    color: '#f4f4f5', borderRadius: '6px', padding: '8px 10px', fontSize: '13px', width: '100%',
  }
  const labelStyle = { color: "var(--text-secondary)", fontSize: '11px', display: 'block', marginBottom: '4px' }

  const navBtn = (url, label) => (
    <button
      type="button"
      onClick={() => followLink(url)}
      disabled={!url || loading}
      style={{
        background: url ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.02)',
        border: `1px solid ${url ? 'rgba(255,255,255,0.15)' : 'rgba(255,255,255,0.06)'}`,
        borderRadius: '8px', color: url ? '#f4f4f5' : "var(--text-ghost)",
        padding: '8px 16px', fontSize: '13px', cursor: url && !loading ? 'pointer' : 'not-allowed',
      }}
    >
      {label}
    </button>
  )

  return (
    <div>
      <h3 style={{ color: '#f4f4f5', fontSize: '15px', fontWeight: '600', marginBottom: '2px' }}>API Tester</h3>
      <p style={{ color: "var(--text-secondary)", fontSize: '12px', marginBottom: '16px' }}>
        One-off raw GET to Torn's v2 API, proxied through this Worker — useful when api.torn.com
        isn't reachable from your own network. Uses your own stored API key server-side; it's
        never shown here. <code>comment=OccHub</code> is added automatically if not already present.
      </p>

      <form onSubmit={handleSubmit} style={{
        background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '10px', padding: '16px', marginBottom: '20px',
      }}>
        <div style={{ marginBottom: '12px' }}>
          <label style={labelStyle}>Path or full URL</label>
          <input style={inputStyle} required value={path} onChange={e => setPath(e.target.value)}
            placeholder="faction/attacks?limit=5&sort=DESC — or paste a full https://api.torn.com/... URL" />
        </div>
        <button type="submit" disabled={loading} style={{
          background: 'linear-gradient(135deg, #b3123f, #6d28d9)', border: 'none',
          borderRadius: '8px', color: '#f4f4f5', padding: '8px 20px',
          fontSize: '13px', cursor: loading ? 'not-allowed' : 'pointer', opacity: loading ? 0.6 : 1,
        }}>
          {loading ? 'Sending…' : 'Send'}
        </button>
      </form>

      {error && (
        <p style={{ color: '#f87171', fontSize: '13px', marginBottom: '16px' }}>{error}</p>
      )}

      {result && (
        <div>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '8px', fontSize: '12px' }}>
            <span style={{ color: "var(--text-faint)" }}>{result.requested_url}</span>
            <span style={{
              color: result.status >= 200 && result.status < 300 ? '#22c55e' : '#f87171',
              fontWeight: '600',
            }}>
              {result.status}
            </span>
          </div>
          <pre style={{
            background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '8px', padding: '14px', fontSize: '12px', color: '#d4d4d8',
            overflow: 'auto', maxHeight: '600px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {JSON.stringify(result.body, null, 2)}
          </pre>

          <div style={{ display: 'flex', gap: '10px', marginTop: '12px' }}>
            {navBtn(links.prev, '← Prev')}
            {navBtn(links.next, 'Next →')}
          </div>
        </div>
      )}
    </div>
  )
}
