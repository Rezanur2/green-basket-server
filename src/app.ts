import express, { type Express, type Request, type Response } from 'express';
import { toNodeHandler } from 'better-auth/node';
import { auth } from './config/auth.ts';
import router from './routes/index.ts';
import globalErrorHandler from './middleware/globalErrorHandler.ts';
import { StripeWebhookController } from './modules/stripe/stripe-webhook.controller.ts';

const app: Express = express();

app.all('/api/auth/*splat', toNodeHandler(auth));

app.post(
  '/api/v1/webhooks/stripe',
  express.raw({ type: 'application/json' }),
  StripeWebhookController.handleWebhook,
);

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