import { useState } from 'react'
import { API_BASE_URL } from '../../config/api'

// Lets an admin see a raw Torn API response without needing api.torn.com to
// be reachable from their own machine — this Worker calls Torn constantly
// already, so it just proxies one GET through, server-side. The key is only
// ever sent for this one request; nothing here is stored.
export default function ApiTesterTab() {
  const [path, setPath] = useState('faction/attacks?limit=5&sort=DESC')
  const [key, setKey] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)

  const token = localStorage.getItem('occultusSession')

  async function handleSend(e) {
    e.preventDefault()
    setLoading(true); setError(null); setResult(null)
    try {
      const res = await fetch(`${API_BASE_URL}/api/admin/api-tester`, {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, key }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
      setResult(json)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const inputStyle = {
    background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.12)',
    color: '#f4f4f5', borderRadius: '6px', padding: '8px 10px', fontSize: '13px', width: '100%',
  }
  const labelStyle = { color: "var(--text-secondary)", fontSize: '11px', display: 'block', marginBottom: '4px' }

  return (
    <div>
      <h3 style={{ color: '#f4f4f5', fontSize: '15px', fontWeight: '600', marginBottom: '2px' }}>API Tester</h3>
      <p style={{ color: "var(--text-secondary)", fontSize: '12px', marginBottom: '16px' }}>
        One-off raw GET to Torn's v2 API, proxied through this Worker — useful when api.torn.com
        isn't reachable from your own network. The key below is used for this single request only
        and is never stored or logged.
      </p>

      <form onSubmit={handleSend} style={{
        background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '10px', padding: '16px', marginBottom: '20px',
      }}>
        <div style={{ marginBottom: '12px' }}>
          <label style={labelStyle}>Path (after https://api.torn.com/v2/)</label>
          <input style={inputStyle} required value={path} onChange={e => setPath(e.target.value)}
            placeholder="faction/attacks?limit=5&sort=DESC" />
        </div>
        <div style={{ marginBottom: '12px' }}>
          <label style={labelStyle}>Your API key</label>
          <input style={inputStyle} required type="password" value={key} onChange={e => setKey(e.target.value)}
            placeholder="Only used for this one request" autoComplete="off" />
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
        </div>
      )}
    </div>
  )
}
