import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiError, HealthResponse } from '../../shared/types.ts';

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(cors());
app.use(express.json());

// API routes
app.get('/api/health', (_req, res) => {
  const body: HealthResponse = { status: 'ok', time: new Date().toISOString() };
  res.json(body);
});

// Production: serve built React app
if (process.env.NODE_ENV === 'production') {
  const dist = path.join(__dirname, '../../client/dist');
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

// Error handler: never leak internals
const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  console.error(err);
  const body: ApiError = { error: { code: 'INTERNAL', message: 'Internal Server Error' } };
  res.status(500).json(body);
};
app.use(onError);

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
