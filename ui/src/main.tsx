import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ChakraProvider, defaultSystem } from '@chakra-ui/react'
import { BrowserRouter } from 'react-router'
import App from './App'
import { setWorkerFactory } from './plugins/host'
import './styles.css'
import './select.css'
import './live.css'

setWorkerFactory(
  (name) =>
    new Worker(new URL('./plugins/runtime.worker.ts', import.meta.url), { type: 'module', name }),
)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ChakraProvider value={defaultSystem}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ChakraProvider>
  </StrictMode>,
)
