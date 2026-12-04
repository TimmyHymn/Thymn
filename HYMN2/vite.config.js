import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// GitHub Pages 部署路徑：https://timmyhymn.github.io/Thymn/HYMN2/
export default defineConfig({
  base: '/Thymn/HYMN2/',
  plugins: [react()],
  build: {
    outDir: 'dist',
    assetsInlineLimit: 0
  }
})
