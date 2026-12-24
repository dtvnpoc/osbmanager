import { useEffect, useRef, useState } from 'react'
import { Btn } from './ui'

export function VoiceConnection({ token, clientID, sessionID }: {
  token: string
  clientID: string
  sessionID: string
}) {
  const socket = useRef<WebSocket | null>(null)
  const [status, setStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')

  function close() {
    const ws = socket.current
    socket.current = null
    ws?.close()
  }

  useEffect(() => close, [])

  function start() {
    if (socket.current) return
    const url = new URL('/ws/ui/voice', window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(url)
    socket.current = ws
    setStatus('connecting')
    ws.onopen = () => {
      if (socket.current === ws) ws.send(JSON.stringify({ type: 'open', token, clientID, sessionID }))
    }
    ws.onmessage = (event) => {
      if (socket.current !== ws) return
      if (event.data === '{"type":"ready"}') setStatus('connected')
      else fail()
    }
    function fail() {
      if (socket.current !== ws) return
      close()
      setStatus('error')
    }
    ws.onerror = fail
    ws.onclose = fail
  }

  const active = status === 'connecting' || status === 'connected'
  return (
    <div className="osb-voice-dock" role="region" aria-label="Voice connection test">
      <Btn size="xs" variant="outline" onClick={active ? () => { close(); setStatus('idle') } : start}>
        {active ? 'Stop voice' : 'Start voice'}
      </Btn>
      <span role="status" className="osb-muted">
        {status === 'connected' ? 'Voice connected' : status === 'connecting' ? 'Connecting…' :
          status === 'error' ? 'Voice connection unavailable on this client.' : 'Connection test only. No audio.'}
      </span>
    </div>
  )
}
