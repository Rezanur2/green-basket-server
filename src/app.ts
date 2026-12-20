import express, { type Express, type Request, type Response } from 'express';

const app: Express = express();

app.get('/', (_req: Request, res: Response) => {
  res.send('Hello Green Basket!');
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: { status: 'ok' } });
});

export default app;