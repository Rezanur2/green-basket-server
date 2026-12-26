import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { toNodeHandler } from 'better-auth/node';
import { auth } from './config/auth.ts';
import { db, ensureMongoConnected } from './config/db.ts';
import router from './routes/index.ts';
import globalErrorHandler from './middleware/globalErrorHandler.ts';
import { StripeWebhookController } from './modules/stripe/stripe-webhook.controller.ts';

const app: Express = express();

async function requireDatabaseConnection(
  _req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    await ensureMongoConnected();
    next();
  } catch (error) {
    next(error);
  }
}

app.all('/api/auth/*splat', requireDatabaseConnection, toNodeHandler(auth));

app.post(
  '/api/v1/webhooks/stripe',
  express.raw({ type: 'application/json' }),
  requireDatabaseConnection,
  StripeWebhookController.handleWebhook,
);

app.use(express.json());

app.use('/api/v1', requireDatabaseConnection, router);

app.get('/', (req: Request, res: Response) => {
  res.send('Hello Green Basket!');
});

app.get('/api/health', async (req: Request, res: Response) => {
  try {
    await ensureMongoConnected();
    await db.command({ ping: 1 });
    res.status(200).json({
      success: true,
      data: { status: 'ok', db: 'connected' },
    });
  } catch {
    res.status(503).json({
      success: false,
      message: 'Database readiness check failed.',
      code: 'DB_UNAVAILABLE',
      data: { status: 'error', db: 'disconnected' },
    });
  }
});

app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: 'Route not found.',
    code: 'NOT_FOUND',
  });
});

app.use(globalErrorHandler);

export default app;