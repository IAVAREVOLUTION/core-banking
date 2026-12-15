import { defineConfig } from '@playwright/test';

/**
 * Flujos grabados de punta a punta (e2e/). Cada corrida graba un video .webm
 * en test-results/. Escriben en la base de Supabase real: los registros que
 * crean llevan el prefijo "DEMO PW" para identificarlos.
 *
 *   npm run e2e:demo     → ritmo de demo (lento, con subtítulos) para video
 *   npm run e2e          → ritmo normal, sólo para verificar que el flujo pasa
 */
const PORT = Number(process.env.E2E_PORT || 5199);
// Los workers heredan el entorno del proceso principal: e2e/helpers lee E2E_DEMO para las pausas.
if (process.argv.includes('--project=demo')) process.env.E2E_DEMO = '1';

export default defineConfig({
  testDir: './e2e',
  timeout: 45 * 60 * 1000,          // el flujo completo valida ~20 documentos con IA
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1600, height: 900 },
    video: { mode: 'on', size: { width: 1600, height: 900 } },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    actionTimeout: 30_000,
    navigationTimeout: 180_000,
  },
  projects: [
    { name: 'rapido' },
    { name: 'demo', use: { launchOptions: { slowMo: 250 } } },
  ],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
