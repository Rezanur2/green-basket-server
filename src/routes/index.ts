import { Router } from 'express';
import { productRouter } from '../modules/product/product.route.ts';
import { paymentRouter } from '../modules/payment/payment.route.ts';

const router = Router();
const moduleRoutes = [
  {
    path: '/products',
    route: productRouter,
  },
  {
    path: '/payments',
    route: paymentRouter,
  }
];

moduleRoutes.forEach((route) => {
  router.use(route.path, route.route);
});

export default router;
