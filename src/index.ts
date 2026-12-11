import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'http';
import { loadMasterGameData } from './gameData';
import { RealtimeHub } from './battle/RealtimeHub';
import { createApiRouter } from './routes/api';

const PORT = Number(process.env.PORT || 2567);

async function bootstrap() {
  await loadMasterGameData();

  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = http.createServer(app);
  const hub = new RealtimeHub(server);

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      game: 'VoraCrush: Elemental Kingdoms',
      timeUtc: new Date().toISOString(),
      realtime: hub.getStats()
    });
  });

  app.use('/api', createApiRouter(hub));

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[VoraCrush Server] Listening on port ${PORT} (HTTP + WS /ws)`);
  });
}

bootstrap().catch((err) => {
  console.error('[VoraCrush Server] Fatal startup error:', err);
  process.exit(1);
});
