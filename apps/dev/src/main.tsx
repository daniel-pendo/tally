import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { bootPendo } from './lib/pendo-boot'

// The app calls pendo as soon as it renders, so render once Pendo has booted.
// `finally`: a failed boot must not leave a blank page.
void bootPendo().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
