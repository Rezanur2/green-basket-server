import { Router } from 'express';
import {
  adminProductRouter,
  managerProductRouter,
  productRouter,
} from '../modules/product/product.route.ts';
import {
  adminCategoryRouter,
  publicCategoryRouter,
} from '../modules/category/category.route.ts';
import { cartRouter } from '../modules/cart/cart.route.ts';
import { managerRouter } from '../modules/manager/manager.route.ts';
import {
  adminTransactionRouter,
  paymentRouter,
} from '../modules/payment/payment.route.ts';
import { publicStoreRouter, storeRouter } from '../modules/store/store.route.ts';
import { meRouter, userRouter } from '../modules/user/user.route.ts';
import { orderRouter } from '../modules/order/order.route.ts';
import { managerOrderRouter } from '../modules/order/manager-order.route.ts';
import { adminOrderRouter } from '../modules/order/admin-order.route.ts';
import { analyticsRouter } from '../modules/analytics/analytics.route.ts';
import { aiRouter } from '../modules/ai/ai.route.ts';

const router = Router();
const moduleRoutes = [
  {
    path: '/stores',
    route: publicStoreRouter,
  },
  {
    path: '/categories',
    route: publicCategoryRouter,
  },
  {
    path: '/products',
    route: productRouter,
  },
  {
    path: '/manager/products',
    route: managerProductRouter,
  },
  {
    path: '/manager/orders',
    route: managerOrderRouter,
  },
  {
    path: '/cart',
    route: cartRouter,
  },
  {
    path: '/orders',
    route: orderRouter,
  },
  {
    path: '/payments',
    route: paymentRouter,
  },
  {
    path: '/users',
    route: meRouter,
  },
  {
    path: '/admin/categories',
    route: adminCategoryRouter,
  },
  {
    path: '/admin/managers',
    route: managerRouter,
  },
  {
    path: '/admin/products',
    route: adminProductRouter,
  },
  {
    path: '/admin/stores',
    route: storeRouter,
  },
  {
    path: '/admin/orders',
    route: adminOrderRouter,
  },
  {
    path: '/admin/transactions',
    route: adminTransactionRouter,
  },
  {
    path: '/admin/users',
    route: userRouter,
  },
  {
    path: '/analytics',
    route: analyticsRouter,
  },
  {
    path: '/ai',
    route: aiRouter,
  }
];

moduleRoutes.forEach((route) => {
  router.use(route.path, route.route);
});

export default router;
