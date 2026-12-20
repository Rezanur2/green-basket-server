import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import router from './routes/index.ts';
import globalErrorHandler from './middleware/globalErrorHandler.ts';

const app: Express = express();
app.use(express.json());

app.use('/api/v1', router);

app.get('/', (req: Request, res: Response) => {
  res.send('Hello Green Basket!');
});

app.get('/api/health', (req: Request, res: Response) => {
  res.status(200).json({ success: true, data: { status: 'ok' } });
});

app.use(globalErrorHandler);

export default app;