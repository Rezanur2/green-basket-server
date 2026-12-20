import { Router, type IRouter } from 'express';

const router: IRouter = Router();
const moduleRoutes: { path: string; route: IRouter }[] = [];

moduleRoutes.forEach((route) => {
  router.use(route.path, route.route);
});

export default router;